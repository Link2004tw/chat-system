// Smoke test for the Firestore request store (phase 5 of the Mongo →
// Firestore migration). Requires the Firestore emulator on localhost:8080:
//
//   npx firebase emulators:start --only firestore --project demo-chat
//   npx tsx scripts/smoke-requests.ts

process.env.FIRESTORE_EMULATOR_HOST ||= "localhost:8080";

import {
  acceptFriendRequest,
  cancelFriendRequest,
  createJoinRequest,
  declineFriendRequest,
  getFriendCount,
  getFriendRequests,
  getFriends,
  getJoinRequests,
  isFriend,
  removeFriend,
  RequestError,
  respondToJoinRequest,
  sendFriendRequest,
} from "../db/requests.store.js";
import { createGroupChat, getChatById, isUserInChat } from "../db/chats.store.js";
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

async function expectError(
  label: string,
  code: string,
  fn: () => Promise<unknown>,
) {
  try {
    await fn();
    check(label, false, "no error thrown");
  } catch (e) {
    check(label, e instanceof RequestError && e.code === code, String(e));
  }
}

async function wipe() {
  await firestore().recursiveDelete(firestore().collection("users"));
  await firestore().recursiveDelete(firestore().collection("usernames"));
  await firestore().recursiveDelete(firestore().collection("chats"));
  await firestore().recursiveDelete(firestore().collection("friendRequests"));
  await firestore().recursiveDelete(firestore().collection("chatRequests"));
}

async function main() {
  await wipe();

  await getOrCreateUserByClerkId("user_alice", { username: "alice" });
  await getOrCreateUserByClerkId("user_bob", { username: "bob" });
  await getOrCreateUserByClerkId("user_carol", { username: "carol" });

  console.log("Sending friend requests…");
  const sent = await sendFriendRequest("user_alice", "user_bob", "hey bob");
  check("alice → bob request created", sent.success && sent.requestId === "user_alice_user_bob");
  await expectError("duplicate pending blocked", "already-pending", () =>
    sendFriendRequest("user_alice", "user_bob"));
  await expectError("reverse pending blocked", "already-pending", () =>
    sendFriendRequest("user_bob", "user_alice"));
  await expectError("self-request blocked", "self", () =>
    sendFriendRequest("user_alice", "user_alice"));
  await expectError("unknown user blocked", "not-found", () =>
    sendFriendRequest("user_alice", "user_nobody"));

  const reqs = await getFriendRequests("user_bob");
  check("bob sees ingoing from alice", reqs.ingoingRequests.length === 1 && reqs.ingoingRequests[0]!.from.userId === "user_alice");
  check("bob has no outgoing", reqs.outgoingRequests.length === 0);
  check("request populated", reqs.ingoingRequests[0]!.to.userId === "user_bob" && reqs.ingoingRequests[0]!.message === "hey bob");

  console.log("Accepting…");
  await acceptFriendRequest("user_alice_user_bob", "user_bob");
  check("mutual friendship", (await isFriend("user_alice", "user_bob")) && (await isFriend("user_bob", "user_alice")));
  check("friend count", (await getFriendCount("user_alice")) === 1);
  await expectError("cannot accept again", "already-processed", () =>
    acceptFriendRequest("user_alice_user_bob", "user_bob"));
  const friends = await getFriends("user_alice");
  check(
    "friends list with dmChatId",
    friends.length === 1 && friends[0]!.username === "bob" && friends[0]!.dmChatId === "user_alice_user_bob",
    JSON.stringify(friends),
  );
  await expectError("cannot request an existing friend", "already-friends", () =>
    sendFriendRequest("user_alice", "user_bob"));

  console.log("Decline + cancel…");
  await sendFriendRequest("user_alice", "user_carol");
  await declineFriendRequest("user_alice_user_carol", "user_carol");
  check("declined not listed", (await getFriendRequests("user_carol")).ingoingRequests.length === 0);
  // Re-send after decline works (the pair doc is reusable once not pending):
  const resend = await sendFriendRequest("user_alice", "user_carol");
  check("re-send after decline succeeds", resend.success === true);
  await cancelFriendRequest("user_alice_user_carol", "user_alice");
  check("cancelled gone", (await getFriendRequests("user_alice")).outgoingRequests.length === 0);

  await sendFriendRequest("user_bob", "user_carol");
  await expectError("non-recipient cannot decline", "not-authorized", () =>
    declineFriendRequest("user_bob_user_carol", "user_alice"));
  await cancelFriendRequest("user_bob_user_carol", "user_bob");

  console.log("Remove friend…");
  await removeFriend("user_alice", "user_bob");
  check("friendship removed both ways", !(await isFriend("user_alice", "user_bob")) && !(await isFriend("user_bob", "user_alice")));
  check("friend count back to zero", (await getFriendCount("user_alice")) === 0);

  console.log("Join requests…");
  const privateChat = await createGroupChat({
    creatorId: "user_alice",
    name: "Private",
    memberIds: [],
    access: "private",
  });
  await expectError("private room join request rejected", "invalid-chat", () =>
    createJoinRequest(privateChat._id, "user_carol"));
  const publicChat = await createGroupChat({
    creatorId: "user_alice",
    name: "Public room",
    memberIds: [],
    access: "public",
  });
  await expectError("public room join request rejected", "invalid-chat", () =>
    createJoinRequest(publicChat._id, "user_carol"));

  const protectedChat2 = await createGroupChat({
    creatorId: "user_alice",
    name: "Secret2",
    memberIds: [],
    access: "protected",
  });
  const joinReq = await createJoinRequest(protectedChat2._id, "user_carol");
  check("join request created", joinReq.requestId === `${protectedChat2._id}_user_carol`);
  await expectError("duplicate join request blocked", "already-pending", () =>
    createJoinRequest(protectedChat2._id, "user_carol"));
  await expectError("non-admin cannot respond", "not-authorized", () =>
    respondToJoinRequest({ chatId: protectedChat2._id, requestId: joinReq.requestId, action: "accept", clerkUserId: "user_bob" }));

  const pending = await getJoinRequests(protectedChat2._id);
  check("admin sees pending request", pending.length === 1 && pending[0]!.user.userId === "user_carol" && pending[0]!.requestId === joinReq.requestId);

  await respondToJoinRequest({ chatId: protectedChat2._id, requestId: joinReq.requestId, action: "accept", clerkUserId: "user_alice" });
  const afterAccept = await getChatById(protectedChat2._id);
  check("accepted user became member", afterAccept !== null && isUserInChat(afterAccept, "user_carol"));
  check("pending list empty after accept", (await getJoinRequests(protectedChat2._id)).length === 0);

  console.log(failures === 0 ? "\nAll smoke checks passed ✓" : `\n${failures} check(s) failed ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
