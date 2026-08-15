// Firestore-backed request store — phase 5 of the MongoDB → Firestore
// migration.
//
// Design:
//  - `friendRequests/{fromId_toId}` — one doc per unordered pair (sorted
//    ids), with directional `from`/`to` fields. Duplicate pending requests
//    in either direction are impossible by construction; after a decline or
//    cancel the doc is reusable for a new attempt.
//  - `chatRequests/{chatId_userId}` — one pending join request per user per
//    chat (doc id prevents duplicates), plus `chatId`/`userId` fields for
//    queries.
//  - Response shapes mirror the current Mongoose `.populate()` output so the
//    client contract is unchanged.

import { FieldValue } from "firebase-admin/firestore";
import type { QueryDocumentSnapshot } from "firebase-admin/firestore";
import { firestore } from "./firestore.js";
import { getUserByClerkId } from "./users.store.js";
import { getChatById, getOrCreateDMs, isAdmin } from "./chats.store.js";

export type FriendRequestStatus =
  | "pending"
  | "accepted"
  | "declined"
  | "cancelled";

/** Typed error so the route layer can map to HTTP codes at cutover. */
export class RequestError extends Error {
  constructor(
    readonly code:
      | "self"
      | "not-found"
      | "already-friends"
      | "already-pending"
      | "already-processed"
      | "not-authorized"
      | "invalid-chat",
    message: string,
  ) {
    super(message);
    this.name = "RequestError";
  }
}

interface FriendRequestDoc {
  from: string;
  to: string;
  status: FriendRequestStatus;
  message: string | null;
  createdAt: Date;
  updatedAt: Date;
  respondedAt: Date | null;
}

/** Populated user shape used inside request/friend responses. */
export interface RequestUserView {
  _id: string;
  userId: string;
  username: string;
  profileImageUrl: string;
}

export interface FriendRequestView {
  _id: string;
  from: RequestUserView;
  to: RequestUserView;
  status: FriendRequestStatus;
  message: string | null;
  createdAt: string;
  respondedAt: string | null;
}

export interface JoinRequestView {
  requestId: string;
  requestedAt: string;
  user: {
    userId: string;
    username: string;
    firstName: string | null;
    imageUrl: string;
  };
}

const friendRequests = () => firestore().collection("friendRequests");
const chatRequests = () => firestore().collection("chatRequests");
const users = () => firestore().collection("users");

const pairKey = (a: string, b: string) => [a, b].sort().join("_");

function toDate(v: unknown): Date {
  if (v instanceof Date) return v;
  if (v && typeof v === "object" && "toDate" in v) {
    return (v as { toDate(): Date }).toDate();
  }
  return new Date(0);
}

function fromDoc(s: QueryDocumentSnapshot): FriendRequestDoc {
  const d = s.data();
  return {
    from: d.from,
    to: d.to,
    status: d.status ?? "pending",
    message: d.message ?? null,
    createdAt: toDate(d.createdAt),
    updatedAt: toDate(d.updatedAt),
    respondedAt: d.respondedAt ? toDate(d.respondedAt) : null,
  };
}

async function userView(clerkId: string): Promise<RequestUserView> {
  const user = await getUserByClerkId(clerkId);
  return {
    _id: clerkId,
    userId: clerkId,
    username: user?.username ?? "",
    profileImageUrl: user?.profileImageUrl ?? "",
  };
}

async function toFriendRequestView(
  id: string,
  doc: FriendRequestDoc,
): Promise<FriendRequestView> {
  const [from, to] = await Promise.all([userView(doc.from), userView(doc.to)]);
  return {
    _id: id,
    from,
    to,
    status: doc.status,
    message: doc.message,
    createdAt: doc.createdAt.toISOString(),
    respondedAt: doc.respondedAt ? doc.respondedAt.toISOString() : null,
  };
}

async function friendsList(clerkId: string): Promise<string[]> {
  const snap = await users().doc(clerkId).get();
  if (!snap.exists) throw new RequestError("not-found", "User not found");
  return (snap.data()!.friends as string[]) ?? [];
}

/**
 * The friend-request doc between two users (any status), or null — used by
 * the user search / profile routes to compute `friendRequestStatus`.
 */
export async function getFriendRequestBetween(
  a: string,
  b: string,
): Promise<FriendRequestView | null> {
  const snap = await friendRequests().doc(pairKey(a, b)).get();
  if (!snap.exists) return null;
  return toFriendRequestView(snap.id, fromDoc(snap as QueryDocumentSnapshot));
}

// ── Friend requests ─────────────────────────────────────────────────────

/** Sends (or re-sends) a friend request. Fails if already friends or a
 * request is pending in either direction. */
export async function sendFriendRequest(
  senderId: string,
  targetClerkId: string,
  message?: string,
): Promise<{ success: boolean; requestId: string }> {
  if (senderId === targetClerkId) {
    throw new RequestError("self", "Cannot send request to yourself");
  }
  const [sender, target] = await Promise.all([
    getUserByClerkId(senderId),
    getUserByClerkId(targetClerkId),
  ]);
  if (!sender || !target) throw new RequestError("not-found", "User not found");
  if (sender.friends.includes(targetClerkId)) {
    throw new RequestError("already-friends", "Already friends");
  }

  const id = pairKey(senderId, targetClerkId);
  const ref = friendRequests().doc(id);
  const snap = await ref.get();
  if (snap.exists && snap.data()!.status === "pending") {
    throw new RequestError("already-pending", "Friend request already exists");
  }

  await ref.set({
    from: senderId,
    to: targetClerkId,
    status: "pending",
    message: message?.trim() || null,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    respondedAt: null,
  });
  return { success: true, requestId: id };
}

/** Pending requests for a user, split into ingoing/outgoing (newest first). */
export async function getFriendRequests(clerkId: string): Promise<{
  ingoingRequests: FriendRequestView[];
  outgoingRequests: FriendRequestView[];
}> {
  const [ingoingSnaps, outgoingSnaps] = await Promise.all([
    friendRequests().where("to", "==", clerkId).where("status", "==", "pending").get(),
    friendRequests().where("from", "==", clerkId).where("status", "==", "pending").get(),
  ]);
  const sortNewest = (docs: QueryDocumentSnapshot[]) =>
    [...docs].sort(
      (a, b) => toDate(b.data().createdAt).getTime() - toDate(a.data().createdAt).getTime(),
    );
  const ingoingRequests = await Promise.all(
    sortNewest(ingoingSnaps.docs).map((s) => toFriendRequestView(s.id, fromDoc(s))),
  );
  const outgoingRequests = await Promise.all(
    sortNewest(outgoingSnaps.docs).map((s) => toFriendRequestView(s.id, fromDoc(s))),
  );
  return { ingoingRequests, outgoingRequests };
}

async function loadRequest(requestId: string): Promise<{
  id: string;
  doc: FriendRequestDoc;
} | null> {
  const snap = await friendRequests().doc(requestId).get();
  if (!snap.exists) return null;
  return { id: snap.id, doc: fromDoc(snap as QueryDocumentSnapshot) };
}

/** Accepts a pending request sent to [clerkId]; adds mutual friendship in a
 * transaction. */
export async function acceptFriendRequest(
  requestId: string,
  clerkId: string,
): Promise<{ success: boolean }> {
  await firestore().runTransaction(async (tx) => {
    const ref = friendRequests().doc(requestId);
    const snap = await tx.get(ref);
    if (!snap.exists) throw new RequestError("not-found", "Request not found");
    const doc = fromDoc(snap as unknown as QueryDocumentSnapshot);
    if (doc.to !== clerkId) {
      throw new RequestError("not-authorized", "Not authorized to accept this request");
    }
    if (doc.status !== "pending") {
      throw new RequestError("already-processed", "Request already processed");
    }
    tx.update(ref, {
      status: "accepted",
      respondedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    tx.update(users().doc(doc.from), { friends: FieldValue.arrayUnion(clerkId) });
    tx.update(users().doc(clerkId), { friends: FieldValue.arrayUnion(doc.from) });
  });
  return { success: true };
}

/** Declines a pending request sent to [clerkId]. */
export async function declineFriendRequest(
  requestId: string,
  clerkId: string,
): Promise<{ success: boolean }> {
  const found = await loadRequest(requestId);
  if (!found) throw new RequestError("not-found", "Request not found");
  if (found.doc.to !== clerkId) {
    throw new RequestError("not-authorized", "Not authorized to decline this request");
  }
  if (found.doc.status !== "pending") {
    throw new RequestError("already-processed", "Request already processed");
  }
  await friendRequests().doc(requestId).update({
    status: "declined",
    respondedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  return { success: true };
}

/** Cancels (deletes) the caller's own pending outgoing request. */
export async function cancelFriendRequest(
  requestId: string,
  clerkId: string,
): Promise<{ success: boolean }> {
  const found = await loadRequest(requestId);
  if (!found) throw new RequestError("not-found", "Request not found");
  if (found.doc.from !== clerkId) {
    throw new RequestError("not-authorized", "You can only cancel your own requests");
  }
  if (found.doc.status !== "pending") {
    throw new RequestError("already-processed", "Request already processed — cannot cancel");
  }
  await friendRequests().doc(requestId).delete();
  return { success: true };
}

/** Removes a friendship in both directions. */
export async function removeFriend(
  clerkId: string,
  friendClerkId: string,
): Promise<{ success: boolean }> {
  await firestore().runTransaction(async (tx) => {
    const mine = users().doc(clerkId);
    const theirs = users().doc(friendClerkId);
    const [me, friend] = await Promise.all([tx.get(mine), tx.get(theirs)]);
    if (!me.exists || !friend.exists) {
      throw new RequestError("not-found", "User not found");
    }
    tx.update(mine, { friends: FieldValue.arrayRemove(friendClerkId) });
    tx.update(theirs, { friends: FieldValue.arrayRemove(clerkId) });
  });
  return { success: true };
}

/** A user's friends, each with a ready-to-use DM chat id. */
export async function getFriends(clerkId: string): Promise<
  (RequestUserView & { dmChatId: string })[]
> {
  const ids = await friendsList(clerkId);
  const views = await Promise.all(ids.map((id) => userView(id)));
  const dmChatIds = await getOrCreateDMs(clerkId, ids);
  return views.map((v, i) => ({ ...v, dmChatId: dmChatIds[i]! }));
}

export async function getFriendCount(clerkId: string): Promise<number> {
  return (await friendsList(clerkId)).length;
}

export async function isFriend(
  clerkId: string,
  otherId: string,
): Promise<boolean> {
  return (await friendsList(clerkId)).includes(otherId);
}

// ── Join (chat) requests ────────────────────────────────────────────────

/** Requests to join a protected chat. Fails if already a member or a request
 * is already pending. */
export async function createJoinRequest(
  chatId: string,
  clerkUserId: string,
): Promise<{ status: string; requestId: string }> {
  const chat = await getChatById(chatId);
  if (!chat) throw new RequestError("invalid-chat", "Chat not found");
  if (chat.access !== "protected") {
    throw new RequestError("invalid-chat", "Join requests are only allowed for protected rooms");
  }
  const member = chat.participants.find((p) => p.user.userId === clerkUserId);
  if (member) throw new RequestError("already-pending", "You are already a member of this chat");

  const id = `${chatId}_${clerkUserId}`;
  const ref = chatRequests().doc(id);
  const snap = await ref.get();
  if (snap.exists && snap.data()!.status === "pending") {
    throw new RequestError("already-pending", "Join request already pending");
  }

  await ref.set({
    chatId,
    userId: clerkUserId,
    status: "pending",
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  return { status: "pending", requestId: id };
}

/** Pending join requests for a chat, oldest first. */
export async function getJoinRequests(chatId: string): Promise<JoinRequestView[]> {
  const snaps = await chatRequests()
    .where("chatId", "==", chatId)
    .where("status", "==", "pending")
    .orderBy("createdAt", "asc")
    .get();
  const views: JoinRequestView[] = [];
  for (const s of snaps.docs) {
    const userId = s.data().userId as string;
    const user = await getUserByClerkId(userId);
    views.push({
      requestId: s.id,
      requestedAt: toDate(s.data().createdAt).toISOString(),
      user: {
        userId,
        username: user?.username ?? "",
        firstName: null,
        imageUrl: user?.profileImageUrl ?? "",
      },
    });
  }
  return views;
}

/** The Clerk ID of the user who made a join request, or null. */
export async function getJoinRequestUser(
  requestId: string,
): Promise<string | null> {
  const snap = await chatRequests().doc(requestId).get();
  if (!snap.exists) return null;
  return (snap.data()!.userId as string) ?? null;
}

/** Accept (adds the member) or reject a join request. Admin/owner only. */
export async function respondToJoinRequest({
  chatId,
  requestId,
  action,
  clerkUserId,
}: {
  chatId: string;
  requestId: string;
  action: "accept" | "reject";
  clerkUserId: string;
}): Promise<{ success: boolean }> {
  const chat = await getChatById(chatId);
  if (!chat) throw new RequestError("invalid-chat", "Chat not found");
  if (!isAdmin(chat, clerkUserId)) {
    throw new RequestError("not-authorized", "Only admins can manage join requests");
  }

  const ref = chatRequests().doc(requestId);
  const snap = await ref.get();
  if (!snap.exists || snap.data()!.chatId !== chatId) {
    throw new RequestError("not-found", "Join request not found");
  }
  if (snap.data()!.status !== "pending") {
    throw new RequestError("already-processed", "Join request already processed");
  }

  if (action === "accept") {
    const userId = snap.data()!.userId as string;
    await firestore().batch()
      .update(ref, { status: "approved", updatedAt: FieldValue.serverTimestamp() })
      .set(firestore().collection("chats").doc(chatId).collection("members").doc(userId), {
        userId,
        role: "member",
        mutedUntil: null,
        lastReadMessage: null,
        lastReadAt: null,
        joinedAt: FieldValue.serverTimestamp(),
      })
      .commit();
  } else {
    await ref.update({ status: "rejected", updatedAt: FieldValue.serverTimestamp() });
  }
  return { success: true };
}
