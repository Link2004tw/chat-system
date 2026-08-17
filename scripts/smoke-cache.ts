// Smoke test for the Redis cache layer (backend/tasks.md Phase 11).
// Requires a local Redis (`REDIS_URL`) AND a local CouchDB:
//
//   REDIS_URL=redis://localhost:6379 COUCHDB_URL=http://admin:yourpassword@localhost:5984 \
//     npx tsx scripts/smoke-cache.ts
//
// Skips (exit 0) when Redis is down or not configured. ⚠️ Calls resetCouch(),
// which bulk-deletes all chat_* docs — ONLY run against a throwaway CouchDB,
// never the ngrok remote DB.

import "dotenv/config";
import { createClient } from "redis";
import * as cache from "../db/cache.js";
import { usersStore } from "../db/users.store.js";
import { chatsStore } from "../db/chats.store.js";
import { messagesStore } from "../db/messages.store.js";
import { dictionaryStore } from "../db/dictionary.store.js";
import { resetCouch } from "../db/couch-util.js";

let failures = 0;

function check(label: string, ok: boolean, detail = "") {
  if (ok) {
    console.log(`  ✓ ${label}`);
  } else {
    failures++;
    console.error(`  ✗ ${label} ${detail}`);
  }
}

const USER = "chat:v1:user:";
const CHAT = "chat:v1:chat:";
const UNREAD = "chat:v1:unread:";

async function main() {
  const url = process.env.REDIS_URL;
  if (!url) {
    console.log("Redis cache smoke: skipped (REDIS_URL not set)");
    return;
  }
  let client: ReturnType<typeof createClient>;
  try {
    client = createClient({ url });
    await client.connect();
    await client.ping();
  } catch (err) {
    console.log(
      "Redis cache smoke: skipped (Redis unavailable):",
      err instanceof Error ? err.message : err,
    );
    return;
  }

  // Bootstrap the cache module's client (stores read through it).
  await cache.init();
  if (!cache.isCacheHealthy()) {
    console.log("Redis cache smoke: skipped (cache module not healthy)");
    await client.quit();
    return;
  }

  // Clean the cache namespace (a previous cache-on run may have left keys).
  // NB: redis v6's scanIterator may yield an empty array for a page with no
  // matches — never hand that (or a filtered-out key list) to `del`.
  for await (const item of client.scanIterator({ MATCH: "chat:v1:*", COUNT: 100 })) {
    const keys = Array.isArray(item) ? item.filter(Boolean) : item ? [item] : [];
    if (keys.length > 0) await client.del(keys);
  }

  await resetCouch();

  const exists = (key: string) => client.exists(key);
  const unreadKeys = async (chatId: string) => {
    const keys: string[] = [];
    for await (const item of client.scanIterator({ MATCH: `${UNREAD}${chatId}:*`, COUNT: 100 })) {
      if (Array.isArray(item)) keys.push(...item.filter(Boolean));
      else if (item) keys.push(item);
    }
    return keys;
  };

  console.log("Cache API unit tests…");
  const roundtrip = { a: 1, b: "x" };
  await cache.set("chat:v1:test:roundtrip", roundtrip, 10000);
  check(
    "set/get round-trip",
    JSON.stringify(await cache.get("chat:v1:test:roundtrip")) === JSON.stringify(roundtrip),
  );
  await cache.del("chat:v1:test:roundtrip");
  check("del removes key", (await exists("chat:v1:test:roundtrip")) === 0);
  await cache.cacheUnread("testchat", "userA", 3);
  await cache.cacheUnread("testchat", "userB", 5);
  await cache.set("chat:v1:chat:testchat", { name: "x" }, 10000);
  await cache.invalidateChat("testchat");
  check(
    "invalidateChat removes chat + all unread keys",
    (await exists("chat:v1:chat:testchat")) === 0 && (await unreadKeys("testchat")).length === 0,
  );
  await cache.cacheUnread("wild", "u1", 1);
  await cache.cacheUnread("wild", "u2", 1);
  await cache.invalidateUnread("wild");
  check("invalidateUnread removes all unread keys", (await unreadKeys("wild")).length === 0);

  console.log("Seeding users + chats…");
  await usersStore.getOrCreateUserByClerkId("user_alice", {
    email: "alice@example.com",
    username: "alice",
    profileImageUrl: "https://img/alice.png",
  });
  await usersStore.getOrCreateUserByClerkId("user_bob", {
    email: "bob@example.com",
    username: "bob",
    profileImageUrl: "https://img/bob.png",
  });
  await usersStore.getOrCreateUserByClerkId("user_carol", {
    email: "carol@example.com",
    username: "carol",
    profileImageUrl: "https://img/carol.png",
  });
  const dm = await chatsStore.getOrCreateDM("user_alice", "user_bob");
  const group = await chatsStore.createGroupChat({
    creatorId: "user_alice",
    name: "Cache Crew",
    memberIds: ["user_bob"],
  });

  console.log("User profile cache…");
  const alice = await usersStore.getUserPublicProfile("user_alice");
  check("getUserPublicProfile warm", (await exists(`${USER}user_alice`)) === 1);
  check(
    "cached shape is public-only",
    alice?.username === "alice" &&
      (JSON.parse((await client.get(`${USER}user_alice`))!) as any).deviceToken === undefined,
    JSON.stringify(alice),
  );
  check("unknown user is not negative-cached", (await exists(`${USER}user_nobody`)) === 0);
  const bulk = await usersStore.getUserPublicProfiles(["user_bob", "user_carol"]);
  check(
    "bulk profiles warm all ids",
    (await exists(`${USER}user_bob`)) === 1 && (await exists(`${USER}user_carol`)) === 1,
  );
  check("bulk profiles returned", bulk.length === 2 && bulk.every((p) => p.username.length > 0));
  await usersStore.updateUserProfile("user_alice", { username: "alice_new" });
  check("profile update invalidates user key", (await exists(`${USER}user_alice`)) === 0);
  const renamed = await usersStore.getUserPublicProfile("user_alice");
  check(
    "re-warm picks up new username",
    renamed?.username === "alice_new",
    JSON.stringify(renamed),
  );

  console.log("Chat view cache…");
  await chatsStore.getChatById(group._id);
  check("getChatById warms chat key", (await exists(`${CHAT}${group._id}`)) === 1);
  await chatsStore.renameChat(group._id, "Cache Crew 2");
  check(
    "renameChat re-caches fresh view",
    JSON.parse((await client.get(`${CHAT}${group._id}`))!).name === "Cache Crew 2",
  );
  await chatsStore.addMember(group._id, "user_carol");
  check("addMember invalidates chat key", (await exists(`${CHAT}${group._id}`)) === 0);
  await chatsStore.getChatById(group._id);
  await chatsStore.setMemberRole(group._id, "user_carol", "admin");
  check("setMemberRole invalidates chat key", (await exists(`${CHAT}${group._id}`)) === 0);
  await chatsStore.getChatById(group._id);
  await chatsStore.removeMember(group._id, "user_carol");
  check("removeMember invalidates chat key", (await exists(`${CHAT}${group._id}`)) === 0);

  console.log("Unread count cache…");
  await messagesStore.createMessage({
    chatId: dm._id,
    clerkUserId: "user_bob",
    content: "hello alice",
  });
  const unread = await chatsStore.getUnreadCountForUser(dm._id, "user_alice");
  check("unread count computed", unread === 1, String(unread));
  check("unread count cached", (await exists(`${UNREAD}${dm._id}:user_alice`)) === 1);
  await messagesStore.createMessage({ chatId: dm._id, clerkUserId: "user_bob", content: "second" });
  check("createMessage clears unread pattern", (await unreadKeys(dm._id)).length === 0);
  const unread2 = await chatsStore.getUnreadCountForUser(dm._id, "user_alice");
  check("recompute after create", unread2 === 2, String(unread2));
  check("recomputed count re-cached", (await exists(`${UNREAD}${dm._id}:user_alice`)) === 1);
  await chatsStore.makeAsRead(dm._id, "user_alice");
  check("makeAsRead invalidates unread key", (await exists(`${UNREAD}${dm._id}:user_alice`)) === 0);
  check("makeAsRead invalidates chat key", (await exists(`${CHAT}${dm._id}`)) === 0);
  await messagesStore.createMessage({ chatId: dm._id, clerkUserId: "user_bob", content: "third" });
  await chatsStore.getUnreadCountForUser(dm._id, "user_alice");
  await chatsStore.advanceReadCursor(dm._id, "user_alice", "unused", new Date().toISOString());
  check(
    "advanceReadCursor invalidates unread key",
    (await exists(`${UNREAD}${dm._id}:user_alice`)) === 0,
  );
  check("advanceReadCursor invalidates chat key", (await exists(`${CHAT}${dm._id}`)) === 0);

  console.log("Dictionary save cache…");
  await chatsStore.getChatById(group._id);
  await dictionaryStore.saveDictionary(group._id, "user_alice", {
    ciphertext: "dGVzdA==",
    iv: "iv",
    authTag: "tag",
    version: 1,
    wraps: [
      {
        userId: "user_alice",
        deviceKeyVersion: 1,
        encKey: "k",
        iv: "i",
        authTag: "t",
        wrapPub: "p",
      },
    ],
  });
  check("saveDictionary invalidates chat key", (await exists(`${CHAT}${group._id}`)) === 0);

  await client.quit();
  console.log(
    failures === 0 ? "All cache smoke checks passed ✓" : `${failures} cache checks FAILED ✗`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Cache smoke failed:", err);
  process.exit(1);
});
