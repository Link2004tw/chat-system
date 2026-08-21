// Smoke test for the CouchDB dictionary store + push-token / device-key
// storage (phase 6 of the Firestore → CouchDB migration). Requires a local
// CouchDB reachable via COUCHDB_URL:
//
//   npx tsx scripts/smoke-dictionary.ts

import "dotenv/config";

import { dictionaryStore, type DictionaryPayload } from "../db/dictionary.store.js";
import { usersStore } from "../db/users.store.js";
import { chatsStore } from "../db/chats.store.js";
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

async function expectError(label: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    check(label, false, "no error thrown");
  } catch {
    check(label, true);
  }
}

function payload(version: number, ciphertext = "abc"): DictionaryPayload {
  return {
    ciphertext,
    iv: "iv1",
    authTag: "tag1",
    version,
    wraps: [
      {
        userId: "user_bob",
        deviceKeyVersion: 1,
        encKey: "wrapkey",
        iv: "wiv",
        authTag: "wtag",
        wrapPub: "wpub",
      },
    ],
  };
}

async function main() {
  // Reset state for repeatable runs (preserves _design/ index docs).
  await resetCouch();

  await usersStore.getOrCreateUserByClerkId("user_alice", { username: "alice" });
  await usersStore.getOrCreateUserByClerkId("user_bob", { username: "bob" });
  await usersStore.getOrCreateUserByClerkId("user_carol", { username: "carol" });
  const chat = await chatsStore.createGroupChat({
    creatorId: "user_alice",
    name: "Crypto",
    memberIds: ["user_bob"],
    access: "protected",
  });

  console.log("Device keys…");
  const v1 = await usersStore.registerEncPublicKey("user_bob", "bobpubkey");
  check("public key version bumps to 1", v1 === 1, String(v1));
  const bob = await usersStore.getUserByClerkId("user_bob");
  check("public key stored", bob?.encPublicKey === "bobpubkey");
  const v2 = await usersStore.registerEncPublicKey("user_bob", "bobpubkey2");
  check("re-register bumps to 2", v2 === 2, String(v2));

  console.log("Push tokens…");
  await usersStore.registerPushToken("user_alice", "tokA");
  await usersStore.registerPushToken("user_bob", "tokB");
  await usersStore.registerPushToken("user_carol", "tokC");
  const tokens = await usersStore.getPushTokens([
    "user_alice",
    "user_bob",
    "user_carol",
    "user_nobody",
  ]);
  check(
    "push tokens resolved (unknown skipped)",
    tokens.length === 3 && tokens.includes("tokA") && tokens.includes("tokC"),
    tokens.join(","),
  );
  await usersStore.registerPushToken("user_alice", "tokA2");
  const tokens2 = await usersStore.getPushTokens(["user_alice"]);
  check("token replaced", tokens2.length === 1 && tokens2[0] === "tokA2");
  const users = await usersStore.getUsersByClerkIds(["user_alice", "user_carol"]);
  check("batch user lookup", users.length === 2 && users.some((u) => u.username === "carol"));

  console.log("Dictionary…");
  const none = await dictionaryStore.getDictionary(chat._id, "user_alice");
  check("no dictionary yet → null", none.dictionary === null);
  check(
    "participants carry keys",
    none.participants.length === 2 &&
      none.participants.find((p) => p.userId === "user_bob")?.encPublicKey === "bobpubkey2",
  );

  const saved = await dictionaryStore.saveDictionary(chat._id, "user_alice", payload(1));
  check("save v1 ok", saved.version === 1);
  const after = await dictionaryStore.getDictionary(chat._id, "user_bob");
  check(
    "dictionary round-trips",
    after.dictionary?.version === 1 &&
      after.dictionary?.ciphertext === "abc" &&
      after.dictionary?.wraps.length === 1,
  );
  await expectError("same version rejected", () =>
    dictionaryStore.saveDictionary(chat._id, "user_alice", payload(1)),
  );
  await expectError("older version rejected", () =>
    dictionaryStore.saveDictionary(chat._id, "user_alice", payload(0)),
  );
  const saved2 = await dictionaryStore.saveDictionary(chat._id, "user_bob", payload(2, "newblob"));
  check("member can save newer version", saved2.version === 2);
  await expectError("stale-version conflict is a DictionaryVersionConflictError", () =>
    dictionaryStore.saveDictionary(chat._id, "user_alice", payload(2)),
  );
  await expectError("non-member cannot save", () =>
    dictionaryStore.saveDictionary(chat._id, "user_carol", payload(3)),
  );
  await expectError("non-member cannot read", () =>
    dictionaryStore.getDictionary(chat._id, "user_carol"),
  );
  await expectError("oversize blob rejected", () =>
    dictionaryStore.saveDictionary(chat._id, "user_alice", payload(3, "x".repeat(64 * 1024 + 1))),
  );

  console.log(failures === 0 ? "\nAll smoke checks passed ✓" : `\n${failures} check(s) failed ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
