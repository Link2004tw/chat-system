// Smoke test for the Firestore chat store (phase 3 of the Mongo → Firestore
// migration). Requires the Firestore emulator on localhost:8080:
//
//   npx firebase emulators:start --only firestore --project demo-chat
//   npx tsx scripts/smoke-chats.ts

process.env.FIRESTORE_EMULATOR_HOST ||= "localhost:8080";

import {
  createGroupChat,
  getChatByName,
  getOrCreateDM,
  getOrCreateDMIds,
  getUserChats,
  getRoomName,
  isUserInChat,
  isOwner,
  isAdmin,
  canSendMessage,
  makeAsRead,
} from "../db/chats.store.js";
import { getOrCreateUserByClerkId } from "../db/users.store.js";
import { firestore } from "../db/firestore.js";

let failures = 0;

function check(label: string, ok: boolean, detail = "") {
  if (ok) {
    console.log(`  ✓ ${label}`);
  } else {
    failures++;
    console.error(`  ✗ ${label} ${detail}`);
  }
}

async function wipe() {
  await firestore().recursiveDelete(firestore().collection("users"));
  await firestore().recursiveDelete(firestore().collection("usernames"));
  await firestore().recursiveDelete(firestore().collection("chats"));
}

async function main() {
  await wipe();

  await getOrCreateUserByClerkId("user_alice", { username: "alice", email: "alice@x.com" });
  await getOrCreateUserByClerkId("user_bob", { username: "bob", email: "bob@x.com" });
  await getOrCreateUserByClerkId("user_carol", { username: "carol", email: "carol@x.com" });

  console.log("Group chats…");
  const group = await createGroupChat({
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

  const byName = await getChatByName("General");
  check("getChatByName finds it", byName?._id === group._id);
  check("getChatByName unknown → null", (await getChatByName("Nope")) === null);

  console.log("DMs…");
  const dm = await getOrCreateDM("user_alice", "user_bob");
  check("dm id is sorted dmKey", dm._id === "user_alice_user_bob", dm._id);
  check("dm access direct, no name", dm.access === "direct" && dm.name === "");
  check("dm has two members", dm.participants.length === 2);

  const dmReverse = await getOrCreateDM("user_bob", "user_alice");
  check("getOrCreateDM is order-independent", dmReverse._id === dm._id);
  const dmId2 = await getOrCreateDMIds("user_bob", "user_alice");
  check("getOrCreateDMIds returns same id", dmId2 === dm._id);
  check("room name is the other user", (await getRoomName(dm._id, "user_alice")) === "bob");
  check("room name for group is its name", (await getRoomName(group._id)) === "General");

  console.log("Chat list…");
  const aliceChats = await getUserChats("user_alice");
  check(
    "alice sees group + dm",
    aliceChats.some((c) => c._id === group._id) && aliceChats.some((c) => c._id === dm._id),
    JSON.stringify(aliceChats.map((c) => c._id)),
  );
  const carolChats = await getUserChats("user_carol");
  check("carol sees group only", carolChats.some((c) => c._id === group._id) && !carolChats.some((c) => c._id === dm._id));

  console.log("Permissions…");
  check("alice is in group + owner", isUserInChat(group, "user_alice") && isOwner(group, "user_alice"));
  check("bob is member, not admin", isUserInChat(group, "user_bob") && !isAdmin(group, "user_bob"));
  check("stranger is not in chat", !isUserInChat(group, "user_nobody"));
  const adminsOnly = await createGroupChat({
    creatorId: "user_alice",
    name: "Staff",
    memberIds: ["user_bob"],
    access: "private",
    canSendMessages: "admins",
  });
  check("members-only send policy blocks member", canSendMessage(adminsOnly, "user_bob") === false);
  check("owner can send under admins policy", canSendMessage(adminsOnly, "user_alice") === true);

  console.log("Read state…");
  const read = await makeAsRead(dm._id, "user_alice");
  check("makeAsRead with no messages reports none", read.updated === false);

  console.log(failures === 0 ? "\nAll smoke checks passed ✓" : `\n${failures} check(s) failed ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
