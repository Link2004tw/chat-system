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

  console.log(failures === 0 ? "\nAll smoke checks passed ✓" : `\n${failures} check(s) failed ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
