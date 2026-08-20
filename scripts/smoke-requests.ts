// Smoke test for the CouchDB request store (phase 5 of the Firestore →
// CouchDB migration). Requires a local CouchDB reachable via COUCHDB_URL:
//
//   npx tsx scripts/smoke-requests.ts

import "dotenv/config";

import { requestsStore, RequestError } from "../db/requests.store.js";
import { chatsStore } from "../db/chats.store.js";
import { usersStore } from "../db/users.store.js";
import { messagesStore } from "../db/messages.store.js";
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

async function expectError(label: string, code: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    check(label, false, "no error thrown");
  } catch (e) {
    check(label, e instanceof RequestError && e.code === code, String(e));
  }
}

async function main() {
  // Reset state for repeatable runs (preserves _design/ index docs).
  await resetCouch();

  await usersStore.getOrCreateUserByClerkId("user_alice", { username: "alice" });
  await usersStore.getOrCreateUserByClerkId("user_bob", { username: "bob" });
  await usersStore.getOrCreateUserByClerkId("user_carol", { username: "carol" });

  console.log("Sending friend requests…");
  const sent = await requestsStore.sendFriendRequest("user_alice", "user_bob", "hey bob");
  check("alice → bob request created", sent.success && sent.requestId === "user_alice_user_bob");
  await expectError("duplicate pending blocked", "already-pending", () =>
    requestsStore.sendFriendRequest("user_alice", "user_bob"),
  );
  await expectError("reverse pending blocked", "already-pending", () =>
    requestsStore.sendFriendRequest("user_bob", "user_alice"),
  );
  await expectError("self-request blocked", "self", () =>
    requestsStore.sendFriendRequest("user_alice", "user_alice"),
  );
  await expectError("unknown user blocked", "not-found", () =>
    requestsStore.sendFriendRequest("user_alice", "user_nobody"),
  );

  const reqs = await requestsStore.getFriendRequests("user_bob");
  check(
    "bob sees ingoing from alice",
    reqs.ingoingRequests.length === 1 && reqs.ingoingRequests[0]!.from.userId === "user_alice",
  );
  check("bob has no outgoing", reqs.outgoingRequests.length === 0);
  check(
    "request populated",
    reqs.ingoingRequests[0]!.to.userId === "user_bob" &&
      reqs.ingoingRequests[0]!.message === "hey bob",
  );

  console.log("Accepting…");
  const accepted = await requestsStore.acceptFriendRequest("user_alice_user_bob", "user_bob");
  check(
    "accept returns the original sender",
    accepted.from === "user_alice",
  );
  check(
    "mutual friendship",
    (await requestsStore.isFriend("user_alice", "user_bob")) &&
      (await requestsStore.isFriend("user_bob", "user_alice")),
  );
  check("friend count", (await requestsStore.getFriendCount("user_alice")) === 1);
  await expectError("cannot accept again", "already-processed", () =>
    requestsStore.acceptFriendRequest("user_alice_user_bob", "user_bob"),
  );
  const friends = await requestsStore.getFriends("user_alice");
  check(
    "friends list with dmChatId",
    friends.length === 1 &&
      friends[0]!.username === "bob" &&
      friends[0]!.dmChatId === "user_alice_user_bob",
    JSON.stringify(friends),
  );
  await expectError("cannot request an existing friend", "already-friends", () =>
    requestsStore.sendFriendRequest("user_alice", "user_bob"),
  );

  console.log("Decline + cancel…");
  await requestsStore.sendFriendRequest("user_alice", "user_carol");
  await requestsStore.declineFriendRequest("user_alice_user_carol", "user_carol");
  check(
    "declined not listed",
    (await requestsStore.getFriendRequests("user_carol")).ingoingRequests.length === 0,
  );
  // Re-send after decline works (the pair doc is reusable once not pending):
  const resend = await requestsStore.sendFriendRequest("user_alice", "user_carol");
  check("re-send after decline succeeds", resend.success === true);
  await requestsStore.cancelFriendRequest("user_alice_user_carol", "user_alice");
  check(
    "cancelled gone",
    (await requestsStore.getFriendRequests("user_alice")).outgoingRequests.length === 0,
  );

  await requestsStore.sendFriendRequest("user_bob", "user_carol");
  await expectError("non-recipient cannot decline", "not-authorized", () =>
    requestsStore.declineFriendRequest("user_bob_user_carol", "user_alice"),
  );
  await requestsStore.cancelFriendRequest("user_bob_user_carol", "user_bob");

  console.log("Remove friend…");
  const removed = await requestsStore.removeFriend("user_alice", "user_bob");
  check(
    "friendship removed both ways",
    !(await requestsStore.isFriend("user_alice", "user_bob")) &&
      !(await requestsStore.isFriend("user_bob", "user_alice")),
  );
  check("friend count back to zero", (await requestsStore.getFriendCount("user_alice")) === 0);

  const dmChat = await chatsStore.getChatById(removed.dmChatId);
  check(
    "DM locked read-only after removal",
    dmChat?.canSendMessages === "admins",
  );
  const dmHistory = await messagesStore.getMessages(removed.dmChatId, 50);
  const removalRow = dmHistory.messages.find((m) => m.event === "friend-removed");
  check(
    "system message explains removal",
    removalRow !== undefined && removalRow.contentType === "system",
  );

  console.log("Re-friend resets DM…");
  await requestsStore.sendFriendRequest("user_bob", "user_alice");
  const refriend = await requestsStore.acceptFriendRequest("user_alice_user_bob", "user_alice");
  check("re-accept succeeds", refriend.success === true);
  const dmAfterRefriend = await chatsStore.getChatById(removed.dmChatId);
  check(
    "DM sendable again after re-friend",
    dmAfterRefriend?.canSendMessages === "everyone",
  );

  console.log("Join requests…");
  const privateChat = await chatsStore.createGroupChat({
    creatorId: "user_alice",
    name: "Private",
    memberIds: [],
    access: "private",
  });
  await expectError("private room join request rejected", "invalid-chat", () =>
    requestsStore.createJoinRequest(privateChat._id, "user_carol"),
  );
  const publicChat = await chatsStore.createGroupChat({
    creatorId: "user_alice",
    name: "Public room",
    memberIds: [],
    access: "public",
  });
  await expectError("public room join request rejected", "invalid-chat", () =>
    requestsStore.createJoinRequest(publicChat._id, "user_carol"),
  );

  const protectedChat2 = await chatsStore.createGroupChat({
    creatorId: "user_alice",
    name: "Secret2",
    memberIds: [],
    access: "protected",
  });
  const joinReq = await requestsStore.createJoinRequest(protectedChat2._id, "user_carol");
  check("join request created", joinReq.requestId === `${protectedChat2._id}_user_carol`);
  await expectError("duplicate join request blocked", "already-pending", () =>
    requestsStore.createJoinRequest(protectedChat2._id, "user_carol"),
  );
  await expectError("non-admin cannot respond", "not-authorized", () =>
    requestsStore.respondToJoinRequest({
      chatId: protectedChat2._id,
      requestId: joinReq.requestId,
      action: "accept",
      clerkUserId: "user_bob",
    }),
  );

  const pending = await requestsStore.getJoinRequests(protectedChat2._id);
  check(
    "admin sees pending request",
    pending.length === 1 &&
      pending[0]!.user.userId === "user_carol" &&
      pending[0]!.requestId === joinReq.requestId,
  );

  await requestsStore.respondToJoinRequest({
    chatId: protectedChat2._id,
    requestId: joinReq.requestId,
    action: "accept",
    clerkUserId: "user_alice",
  });
  const afterAccept = await chatsStore.getChatById(protectedChat2._id);
  check(
    "accepted user became member",
    afterAccept !== null && chatsStore.isUserInChat(afterAccept, "user_carol"),
  );
  check(
    "pending list empty after accept",
    (await requestsStore.getJoinRequests(protectedChat2._id)).length === 0,
  );

  console.log(failures === 0 ? "\nAll smoke checks passed ✓" : `\n${failures} check(s) failed ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
