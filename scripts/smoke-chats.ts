// Smoke test for the CouchDB chat store (phase 3 of the Firestore → CouchDB
// migration). Requires a local CouchDB reachable via COUCHDB_URL:
//
//   npx tsx scripts/smoke-chats.ts

import "dotenv/config";

import { chatsStore } from "../db/chats.store.js";
import { usersStore } from "../db/users.store.js";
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

async function main() {
  // Reset state for repeatable runs (preserves _design/ index docs).
  await resetCouch();

  await usersStore.getOrCreateUserByClerkId("user_alice", {
    username: "alice",
    email: "alice@x.com",
  });
  await usersStore.getOrCreateUserByClerkId("user_bob", { username: "bob", email: "bob@x.com" });
  await usersStore.getOrCreateUserByClerkId("user_carol", {
    username: "carol",
    email: "carol@x.com",
  });

  console.log("Group chats…");
  const group = await chatsStore.createGroupChat({
    creatorId: "user_alice",
    name: "General",
    memberIds: ["user_bob", "user_carol"],
    access: "public",
  });
  check("group created with auto id", typeof group._id === "string" && group._id.length > 8);
  check("group name + access", group.name === "General" && group.access === "public");
  check(
    "three members, alice owner",
    group.participants.length === 3 &&
      group.participants.every((p) => p.user.username.length > 0) &&
      group.participants.find((p) => p.user.userId === "user_alice")?.role === "owner" &&
      group.participants.find((p) => p.user.userId === "user_bob")?.role === "member",
    JSON.stringify(group.participants.map((p) => [p.user.userId, p.role])),
  );

  const byName = await chatsStore.getChatByName("General");
  check("chatsStore.getChatByName finds it", byName?._id === group._id);
  check(
    "chatsStore.getChatByName unknown → null",
    (await chatsStore.getChatByName("Nope")) === null,
  );

  console.log("DMs…");
  const dm = await chatsStore.getOrCreateDM("user_alice", "user_bob");
  check("dm id is sorted dmKey", dm._id === "user_alice_user_bob", dm._id);
  check("dm access direct, no name", dm.access === "direct" && dm.name === "");
  check("dm has two members", dm.participants.length === 2);

  const dmReverse = await chatsStore.getOrCreateDM("user_bob", "user_alice");
  check("chatsStore.getOrCreateDM is order-independent", dmReverse._id === dm._id);
  const dmId2 = await chatsStore.getOrCreateDMIds("user_bob", "user_alice");
  check("chatsStore.getOrCreateDMIds returns same id", dmId2 === dm._id);
  check(
    "room name is the other user",
    (await chatsStore.getRoomName(dm._id, "user_alice")) === "bob",
  );
  check("room name for group is its name", (await chatsStore.getRoomName(group._id)) === "General");

  console.log("Room picture…");
  const noPicture = await chatsStore.getChatById(group._id);
  check("group starts with no picture", noPicture?.pictureUrl === null);
  const withPicture = await chatsStore.updateChatPicture(group._id, "https://img/room.png");
  check(
    "picture set on the chat view",
    withPicture.pictureUrl === "https://img/room.png",
    JSON.stringify(withPicture.pictureUrl),
  );
  const summaryAfter = await chatsStore.getChatSummaries("user_alice");
  const groupSummary = (summaryAfter as any[]).find((s) => s._id === group._id);
  check(
    "summary exposes the room picture",
    groupSummary?.pictureUrl === "https://img/room.png",
    JSON.stringify(groupSummary),
  );
  const cleared = await chatsStore.updateChatPicture(group._id, "");
  check("empty picture clears it", cleared.pictureUrl === null);
  const dmSummary = (summaryAfter as any[]).find((s) => s._id === dm._id);
  check(
    "DM summary never exposes a picture",
    dmSummary?.pictureUrl === undefined,
    JSON.stringify(dmSummary),
  );

  console.log("Room description…");
  check(
    "group starts with no description",
    (await chatsStore.getChatById(group._id))?.description === "",
  );
  const described = await chatsStore.createGroupChat({
    creatorId: "user_alice",
    name: "Book Club",
    memberIds: ["user_bob"],
    access: "private",
    description: "  We read one book a month  ",
  });
  check("description trimmed on create", described.description === "We read one book a month");
  const updatedDescription = await chatsStore.updateChatDescription(group._id, "Now with snacks");
  check(
    "description set on the chat view",
    updatedDescription.description === "Now with snacks",
    JSON.stringify(updatedDescription.description),
  );
  const summaryWithDescription = await chatsStore.getChatSummaries("user_alice");
  const describedSummary = (summaryWithDescription as any[]).find((s) => s._id === group._id);
  check(
    "summary exposes the room description",
    describedSummary?.description === "Now with snacks",
    JSON.stringify(describedSummary),
  );
  const clearedDescription = await chatsStore.updateChatDescription(group._id, "");
  check("empty description clears it", clearedDescription.description === "");

  console.log("Chat list…");
  const aliceChats = await chatsStore.getUserChats("user_alice");
  check(
    "alice sees group + dm",
    aliceChats.some((c) => c._id === group._id) && aliceChats.some((c) => c._id === dm._id),
    JSON.stringify(aliceChats.map((c) => c._id)),
  );
  const carolChats = await chatsStore.getUserChats("user_carol");
  check(
    "carol sees group only",
    carolChats.some((c) => c._id === group._id) && !carolChats.some((c) => c._id === dm._id),
  );

  console.log("Permissions…");
  check(
    "alice is in group + owner",
    chatsStore.isUserInChat(group, "user_alice") && chatsStore.isOwner(group, "user_alice"),
  );
  check(
    "bob is member, not admin",
    chatsStore.isUserInChat(group, "user_bob") && !chatsStore.isAdmin(group, "user_bob"),
  );
  check("stranger is not in chat", !chatsStore.isUserInChat(group, "user_nobody"));
  const adminsOnly = await chatsStore.createGroupChat({
    creatorId: "user_alice",
    name: "Staff",
    memberIds: ["user_bob"],
    access: "private",
    canSendMessages: "admins",
  });
  check(
    "members-only send policy blocks member",
    chatsStore.canSendMessage(adminsOnly, "user_bob") === false,
  );
  check(
    "owner can send under admins policy",
    chatsStore.canSendMessage(adminsOnly, "user_alice") === true,
  );

  console.log("Read state…");
  const read = await chatsStore.makeAsRead(dm._id, "user_alice");
  check("chatsStore.makeAsRead with no messages reports none", read.updated === false);

  // ── Delta since (local-first leaf C1, PLAN-local-first.md) ──
  console.log("Delta since…");
  const sinceChat = await chatsStore.createGroupChat({
    creatorId: "user_alice",
    name: "Since Chat",
    memberIds: ["user_bob"],
    access: "private",
  });
  await new Promise((r) => setTimeout(r, 20)); // ensure updatedAt > creation ts
  const cutoff = new Date().toISOString();

  const d0 = await chatsStore.getChatSummariesSince("user_alice", cutoff);
  check(
    "no changes after cutoff → empty delta",
    d0.chats.length === 0 && d0.deletedChatIds.length === 0 && typeof d0.serverTime === "string",
    JSON.stringify(d0),
  );

  // A message send bumps chat.updatedAt → the chat must appear in the delta.
  const { messagesStore } = await import("../db/messages.store.js");
  await messagesStore.createMessage({
    chatId: sinceChat._id,
    clerkUserId: "user_alice",
    content: "bump",
  });
  const d1 = await chatsStore.getChatSummariesSince("user_alice", cutoff);
  const d1row = (d1.chats as any[]).find((s) => s._id === sinceChat._id);
  check(
    "message send surfaces the chat in the delta",
    d1.chats.length === 1 && d1row?.lastMessage?.content === "bump",
    JSON.stringify(d1.chats),
  );

  // Rename also bumps updatedAt; an unchanged chat stays out.
  // (Sleep past d1.serverTime's millisecond — the delta boundary is strictly
  // greater, and same-ms writes after the snapshot are out of its window.)
  await new Promise((r) => setTimeout(r, 10));
  await chatsStore.renameChat(sinceChat._id, "Since Chat Renamed");
  const d2 = await chatsStore.getChatSummariesSince("user_alice", d1.serverTime);
  check(
    "rename surfaces; serverTime cursor advances",
    (d2.chats as any[]).some((s) => s._id === sinceChat._id && s.name === "Since Chat Renamed"),
    JSON.stringify(d2.chats),
  );

  // Membership removal bumps updatedAt too — but the removed user no longer
  // sees the chat; the remaining owner does.
  await chatsStore.removeMember(sinceChat._id, "user_bob");
  const d3owner = await chatsStore.getChatSummariesSince("user_bob", d2.serverTime);
  const d3alice = await chatsStore.getChatSummariesSince("user_alice", d2.serverTime);
  check(
    "leave/kick invisible to the removed user, visible to the owner",
    !(d3owner.chats as any[]).some((s) => s._id === sinceChat._id) &&
      (d3alice.chats as any[]).some((s) => s._id === sinceChat._id),
    JSON.stringify([d3owner.chats.length, d3alice.chats.length]),
  );

  // Deletion → tombstone reported exactly once per cursor window.
  await chatsStore.deleteChat(sinceChat._id);
  const d4 = await chatsStore.getChatSummariesSince("user_alice", d3alice.serverTime);
  check(
    "deleteChat tombstone appears in deletedChatIds",
    d4.deletedChatIds.includes(sinceChat._id) &&
      !(d4.chats as any[]).some((s) => s._id === sinceChat._id),
    JSON.stringify(d4.deletedChatIds),
  );
  const d5 = await chatsStore.getChatSummariesSince("user_alice", d4.serverTime);
  check(
    "tombstone not re-reported after its cursor window",
    !d5.deletedChatIds.includes(sinceChat._id),
    JSON.stringify(d5.deletedChatIds),
  );
  // Repeated teardown (smoke scripts call deleteChat twice) stays idempotent.
  let repeatDeleteOk = true;
  try {
    await chatsStore.deleteChat(sinceChat._id);
  } catch {
    repeatDeleteOk = false;
  }
  check("deleteChat idempotent across repeats", repeatDeleteOk);

  console.log(failures === 0 ? "\nAll smoke checks passed ✓" : `\n${failures} check(s) failed ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
