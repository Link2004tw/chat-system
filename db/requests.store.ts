// CouchDB-backed request store (migration from Firestore — see tasks.md).
// Replaces the Firestore implementation in place with the same exported
// functions/types, so routes and smoke scripts are unchanged.
//
// Design:
//  - `chat_friendrequests/{fromId_toId}` — one doc per unordered pair
//    (sorted ids), with directional `from`/`to` fields. Duplicate pending
//    requests in either direction are impossible by construction; after a
//    decline or cancel the doc is overwritten for a new attempt.
//  - `chat_chatrequests/{chatId_userId}` — one pending join request per user
//    per chat (doc id prevents duplicates), plus `chatId`/`userId` fields
//    for queries (Mango indexes `["to","status"]` / `["from","status"]` and
//    `["chatId","status","createdAt"]`).
//  - Friendship arrays live on `chat_users/{clerkId}.friends`; accept /
//    remove do two-user RMW with `_rev` + conflict retry. There is a small
//    non-atomic window (documented risk in tasks.md), unlike Firestore's
//    transactions.
//  - Response shapes mirror the old Mongoose `.populate()` output so the
//    client contract is unchanged.

import { couch } from "./couch.js";
import { asRecord, isConflict } from "./db-util.js";
import type { FriendRequestDoc, JoinRequestDoc } from "./schema.js";
import {
  CouchUserSchema,
  FriendRequestDocSchema,
  JoinRequestDocSchema,
  isNotFound,
  parseDoc,
} from "./schema.js";
import { usersStore } from "./users.store.js";
import { chatsStore } from "./chats.store.js";
import { messagesStore } from "./messages.store.js";
import type { MessageView } from "./messages.store.js";

export type FriendRequestStatus = "pending" | "accepted" | "declined" | "cancelled";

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

const FRIEND_REQUESTS = "chat_friendrequests";
const CHAT_REQUESTS = "chat_chatrequests";
const USERS = "chat_users";

const friendRequests = () => couch().db.use(FRIEND_REQUESTS);
const chatRequests = () => couch().db.use(CHAT_REQUESTS);
const users = () => couch().db.use(USERS);

const pairKey = (a: string, b: string) => [a, b].sort().join("_");

function fromDoc(raw: unknown): FriendRequestDoc {
  return parseDoc(
    FriendRequestDocSchema,
    raw,
    FRIEND_REQUESTS,
    (raw as { _id?: string } | null)?._id ?? "?",
  );
}

async function userView(clerkId: string): Promise<RequestUserView> {
  const user = await usersStore.getUserByClerkId(clerkId);
  return {
    _id: clerkId,
    userId: clerkId,
    username: user?.username ?? "",
    profileImageUrl: user?.profileImageUrl ?? "",
  };
}

async function toFriendRequestView(id: string, doc: FriendRequestDoc): Promise<FriendRequestView> {
  const [from, to] = await Promise.all([userView(doc.from), userView(doc.to)]);
  return {
    _id: id,
    from,
    to,
    status: doc.status,
    message: doc.message,
    createdAt: doc.createdAt,
    respondedAt: doc.respondedAt,
  };
}

async function friendsList(clerkId: string): Promise<string[]> {
  const doc = await users()
    .get(clerkId)
    .catch((e) => (isNotFound(e) ? null : Promise.reject(e)));
  // A missing user doc (first app launch — the local user record is created
  // by /chats/all and friends can race it) means no friends yet, not an
  // error: /friends would otherwise 500 until a retry.
  if (!doc) return [];
  return parseDoc(CouchUserSchema, doc, USERS, clerkId).friends;
}

/** Read a friend-request doc by pair id (any status), or null. */
async function loadRequest(requestId: string): Promise<{
  id: string;
  doc: FriendRequestDoc;
  rev: string;
} | null> {
  const doc = await friendRequests()
    .get(requestId)
    .catch((e) => (isNotFound(e) ? null : Promise.reject(e)));
  if (!doc) return null;
  const r = asRecord(doc);
  return {
    id: requestId,
    doc: fromDoc(doc),
    rev: (r._rev as string) ?? "",
  };
}

/**
 * The friend-request doc between two users (any status), or null — used by
 * the user search / profile routes to compute `friendRequestStatus`.
 */
export class RequestsStore {
  async getFriendRequestBetween(a: string, b: string): Promise<FriendRequestView | null> {
    const found = await loadRequest(pairKey(a, b));
    if (!found) return null;
    return toFriendRequestView(found.id, found.doc);
  }

  // ── Friend requests ─────────────────────────────────────────────────────

  /** Sends (or re-sends) a friend request. Fails if already friends or a
   * request is pending in either direction. */
  async sendFriendRequest(
    senderId: string,
    targetClerkId: string,
    message?: string,
  ): Promise<{ success: boolean; requestId: string }> {
    if (senderId === targetClerkId) {
      console.log(`[friend-request] User ${senderId} attempted to send a friend request to themselves`);
      throw new RequestError("self", "Cannot send request to yourself");
    }
    const [sender, target] = await Promise.all([
      usersStore.getUserByClerkId(senderId),
      usersStore.getUserByClerkId(targetClerkId),
    ]);
    if (!sender || !target) {
      console.log(`[friend-request] User not found: sender=${senderId} (${!!sender}), target=${targetClerkId} (${!!target})`);
      throw new RequestError("not-found", "User not found");
    }
    if (sender.friends.includes(targetClerkId)) {
      console.log(`[friend-request] User ${sender.username} (${senderId}) attempted to send a friend request to ${target.username} (${targetClerkId}) but they are already friends`);
      throw new RequestError("already-friends", "Already friends");
    }

    const id = pairKey(senderId, targetClerkId);
    const now = new Date().toISOString();
    const body = {
      from: senderId,
      to: targetClerkId,
      status: "pending" as const,
      message: message?.trim() || null,
      createdAt: now,
      updatedAt: now,
      respondedAt: null,
    };

    // Retry loop handles the race where two sends collide on the same pair
    // (one wins, the loser re-checks and reports already-pending).
    for (let attempt = 0; attempt < 3; attempt++) {
      const existing = await friendRequests()
        .get(id)
        .catch(() => null);
      if (existing && asRecord(existing).status === "pending") {
        console.log(`[friend-request] User ${senderId} attempted to send a friend request to ${targetClerkId} but one is already pending`);
        throw new RequestError("already-pending", "Friend request already exists");
      }
      try {
        if (existing) {
          // Overwrite the reusable (declined/cancelled) doc.
          await friendRequests().insert(
            { ...body, _rev: asRecord(existing)._rev } as Record<string, unknown>,
            id,
          );
        } else {
          await friendRequests().insert(body as Record<string, unknown>, id);
        }
        return { success: true, requestId: id };
      } catch (err) {
        if (!isConflict(err)) throw err;
        // Concurrent write to the same pair — re-read and re-validate.
      }
    }
    throw new RequestError("already-pending", "Friend request already exists");
  }

  /** Pending requests for a user, split into ingoing/outgoing (newest first). */
  async getFriendRequests(clerkId: string): Promise<{
    ingoingRequests: FriendRequestView[];
    outgoingRequests: FriendRequestView[];
  }> {
    // The `by-to-status` / `by-from-status` indexes cover (to|from, status)
    // without createdAt, so sort newest-first in JS (same as the old store).
    const [ingoingRes, outgoingRes] = await Promise.all([
      friendRequests().find({
        selector: { to: clerkId, status: "pending" },
        use_index: "by-to-status",
      }),
      friendRequests().find({
        selector: { from: clerkId, status: "pending" },
        use_index: "by-from-status",
      }),
    ]);
    const sortNewest = (docs: { _id: string }[]) =>
      [...docs].sort((a, b) =>
        (asRecord(b).createdAt as string).localeCompare(asRecord(a).createdAt as string),
      );
    const ingoingRequests = await Promise.all(
      sortNewest(ingoingRes.docs).map((d) => toFriendRequestView(d._id, fromDoc(d))),
    );
    const outgoingRequests = await Promise.all(
      sortNewest(outgoingRes.docs).map((d) => toFriendRequestView(d._id, fromDoc(d))),
    );
    return { ingoingRequests, outgoingRequests };
  }

  /** Adds a Clerk ID to a user's friends array (RMW with `_rev` retry). */
  async addFriendToUser(clerkId: string, friendId: string): Promise<void> {
    await this.updateFriendsArray(clerkId, (friends) => friends.add(friendId));
  }

  /** Removes a Clerk ID from a user's friends array (RMW with `_rev` retry). */
  async removeFriendFromUser(clerkId: string, friendId: string): Promise<void> {
    await this.updateFriendsArray(clerkId, (friends) => friends.delete(friendId));
  }

  /**
   * Read-modify-write of a user's friends array with a 3-attempt `_rev`
   * conflict retry loop. Shared by addFriendToUser/removeFriendFromUser.
   */
  private async updateFriendsArray(
    clerkId: string,
    mutate: (friends: Set<string>) => void,
  ): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const doc = await users()
        .get(clerkId)
        .catch((e) => (isNotFound(e) ? null : Promise.reject(e)));
      if (!doc) throw new RequestError("not-found", "User not found");
      const r = parseDoc(CouchUserSchema, doc, USERS, clerkId);
      const friends = new Set(r.friends);
      mutate(friends);
      try {
        await users().insert({ ...r, friends: [...friends] } as Record<string, unknown>, clerkId);
        return;
      } catch (err) {
        if (!isConflict(err)) throw err;
      }
    }
    throw new Error(`Could not update friends for ${clerkId}: too many conflicts`);
  }

  /** Accepts a pending request sent to [clerkId]; adds mutual friendship.
   * Returns the original sender's clerkId (so the route can notify them) and
   * the DM chat id (so the route can broadcast the policy reset to both
   * participants' open rooms). */
  async acceptFriendRequest(
    requestId: string,
    clerkId: string,
  ): Promise<{ success: boolean; from: string; dmChatId: string }> {
    const found = await loadRequest(requestId);
    if (!found) {
      console.log(`[friend-request] User ${clerkId} attempted to accept request ${requestId} but it was not found`);
      throw new RequestError("not-found", "Request not found");
    }
    if (found.doc.to !== clerkId) {
      console.log(`[friend-request] User ${clerkId} attempted to accept request ${requestId} (from=${found.doc.from}, to=${found.doc.to}) but is not the recipient`);
      throw new RequestError("not-authorized", "Not authorized to accept this request");
    }
    if (found.doc.status !== "pending") {
      console.log(`[friend-request] User ${clerkId} attempted to accept request ${requestId} but it is already ${found.doc.status}`);
      throw new RequestError("already-processed", "Request already processed");
    }

    // Mark accepted first (blocks re-accepts), then add mutual friendship.
    await friendRequests().insert(
      {
        ...asRecord(await friendRequests().get(requestId)),
        status: "accepted",
        respondedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as Record<string, unknown>,
      requestId,
    );
    await this.addFriendToUser(found.doc.from, clerkId);
    await this.addFriendToUser(clerkId, found.doc.from);
    // Re-enable the DM chat (friend removal locks it to read-only) so
    // re-added friends can chat again.
    const dmChatId = await chatsStore.getOrCreateDMIds(found.doc.from, clerkId);
    await chatsStore.updateChatSendPolicy(dmChatId, "everyone");
    return { success: true, from: found.doc.from, dmChatId };
  }

  /** Declines a pending request sent to [clerkId]. Returns the original
   * sender's clerkId so the route can live-notify them. */
  async declineFriendRequest(
    requestId: string,
    clerkId: string,
  ): Promise<{ success: boolean; from: string }> {
    const found = await loadRequest(requestId);
    if (!found) {
      console.log(`[friend-request] User ${clerkId} attempted to decline request ${requestId} but it was not found`);
      throw new RequestError("not-found", "Request not found");
    }
    if (found.doc.to !== clerkId) {
      console.log(`[friend-request] User ${clerkId} attempted to decline request ${requestId} (from=${found.doc.from}, to=${found.doc.to}) but is not the recipient`);
      throw new RequestError("not-authorized", "Not authorized to decline this request");
    }
    if (found.doc.status !== "pending") {
      console.log(`[friend-request] User ${clerkId} attempted to decline request ${requestId} but it is already ${found.doc.status}`);
      throw new RequestError("already-processed", "Request already processed");
    }
    await friendRequests().insert(
      {
        ...asRecord(await friendRequests().get(requestId)),
        status: "declined",
        respondedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as Record<string, unknown>,
      requestId,
    );
    return { success: true, from: found.doc.from };
  }

  /** Cancels (deletes) the caller's own pending outgoing request. Returns
   * the recipient so the route can live-notify them. */
  async cancelFriendRequest(
    requestId: string,
    clerkId: string,
  ): Promise<{ success: boolean; to: string }> {
    const found = await loadRequest(requestId);
    if (!found) {
      console.log(`[friend-request] User ${clerkId} attempted to cancel request ${requestId} but it was not found`);
      throw new RequestError("not-found", "Request not found");
    }
    if (found.doc.from !== clerkId) {
      console.log(`[friend-request] User ${clerkId} attempted to cancel request ${requestId} (from=${found.doc.from}, to=${found.doc.to}) but is not the sender`);
      throw new RequestError("not-authorized", "You can only cancel your own requests");
    }
    if (found.doc.status !== "pending") {
      console.log(`[friend-request] User ${clerkId} attempted to cancel request ${requestId} but it is already ${found.doc.status}`);
      throw new RequestError("already-processed", "Request already processed — cannot cancel");
    }
    await friendRequests().destroy(requestId, found.rev);
    return { success: true, to: found.doc.to };
  }

  /** Removes a friendship in both directions, locks the DM chat (read-only,
   * via `canSendMessages: "admins"`), and posts a system message in the DM so
   * both sides understand why the chat went read-only. Returns the DM id +
   * the system message so the route can broadcast them. */
  async removeFriend(
    clerkId: string,
    friendClerkId: string,
  ): Promise<{ success: boolean; dmChatId: string; systemMessage: MessageView | null }> {
    const [me, other] = await Promise.all([
      usersStore.getUserByClerkId(clerkId),
      usersStore.getUserByClerkId(friendClerkId),
    ]);
    await this.removeFriendFromUser(clerkId, friendClerkId);
    await this.removeFriendFromUser(friendClerkId, clerkId);

    const dmChatId = await chatsStore.getOrCreateDMIds(clerkId, friendClerkId);

    // Post the system message BEFORE locking the DM — createMessage enforces
    // the send policy, so a non-admin sender can't write once it's "admins".
    const systemMessage = await messagesStore.createMessage({
      clerkUserId: clerkId,
      chatId: dmChatId,
      content: `${me?.username ?? "Someone"} removed ${other?.username ?? "you"} as a friend`,
      contentType: "system",
      event: "friend-removed",
    });

    await chatsStore.updateChatSendPolicy(dmChatId, "admins");
    return { success: true, dmChatId, systemMessage };
  }

  /** A user's friends — fast path using bulk cached user profiles. */
  async getFriends(clerkId: string): Promise<(RequestUserView & { dmChatId: string | null })[]> {
    const ids = await friendsList(clerkId);
    if (ids.length === 0) return [];
    const profiles = await usersStore.getUserPublicProfiles(ids);
    return Promise.all(
      profiles.map(async (p) => ({
        _id: p.userId,
        userId: p.userId,
        username: p.username,
        profileImageUrl: p.profileImageUrl,
        dmChatId: await chatsStore.getOrCreateDMIds(clerkId, p.userId),
      })),
    );
  }

  /** Resolve the DM chat id for a single friend (created on demand). */
  async getFriendDm(clerkId: string, friendClerkId: string): Promise<string | null> {
    const ids = await friendsList(clerkId);
    if (!ids.includes(friendClerkId)) return null;
    return chatsStore.getOrCreateDMIds(clerkId, friendClerkId);
  }

  async getFriendCount(clerkId: string): Promise<number> {
    return (await friendsList(clerkId)).length;
  }

  async isFriend(clerkId: string, otherId: string): Promise<boolean> {
    return (await friendsList(clerkId)).includes(otherId);
  }

  // ── Join (chat) requests ────────────────────────────────────────────────

  /** Requests to join a protected chat. Fails if already a member or a request
   * is already pending. */
  async createJoinRequest(
    chatId: string,
    clerkUserId: string,
  ): Promise<{ status: string; requestId: string }> {
    const chat = await chatsStore.getChatById(chatId);
    if (!chat) throw new RequestError("invalid-chat", "Chat not found");
    if (chat.access !== "protected") {
      throw new RequestError("invalid-chat", "Join requests are only allowed for protected rooms");
    }
    const member = chat.participants.find((p) => p.user.userId === clerkUserId);
    if (member) throw new RequestError("already-pending", "You are already a member of this chat");

    const id = `${chatId}_${clerkUserId}`;
    const now = new Date().toISOString();
    const body: Omit<JoinRequestDoc, "_id" | "_rev"> = {
      chatId,
      userId: clerkUserId,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };

    for (let attempt = 0; attempt < 3; attempt++) {
      const existing = await chatRequests()
        .get(id)
        .catch((e) => (isNotFound(e) ? null : Promise.reject(e)));
      if (
        existing &&
        parseDoc(JoinRequestDocSchema, existing, CHAT_REQUESTS, id).status === "pending"
      ) {
        throw new RequestError("already-pending", "Join request already pending");
      }
      try {
        if (existing) {
          await chatRequests().insert(
            { ...body, _rev: asRecord(existing)._rev } as Record<string, unknown>,
            id,
          );
        } else {
          await chatRequests().insert(body as Record<string, unknown>, id);
        }
        return { status: "pending", requestId: id };
      } catch (err) {
        if (!isConflict(err)) throw err;
      }
    }
    throw new RequestError("already-pending", "Join request already pending");
  }

  /** Pending join requests for a chat, oldest first. */
  async getJoinRequests(chatId: string): Promise<JoinRequestView[]> {
    const res = await chatRequests().find({
      selector: { chatId, status: "pending" },
      sort: [{ createdAt: "asc" }],
      use_index: "by-chat-status",
    });
    const views: JoinRequestView[] = [];
    for (const d of res.docs) {
      const userId = (asRecord(d).userId as string) ?? "";
      const user = await usersStore.getUserPublicProfile(userId);
      views.push({
        requestId: d._id,
        requestedAt: (asRecord(d).createdAt as string) ?? "",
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
  async getJoinRequestUser(requestId: string): Promise<string | null> {
    const doc = await chatRequests()
      .get(requestId)
      .catch((e) => (isNotFound(e) ? null : Promise.reject(e)));
    if (!doc) return null;
    return parseDoc(JoinRequestDocSchema, doc, CHAT_REQUESTS, requestId).userId;
  }

  /** Accept (adds the member) or reject a join request. Admin/owner only. */
  async respondToJoinRequest({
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
    const chat = await chatsStore.getChatById(chatId);
    if (!chat) throw new RequestError("invalid-chat", "Chat not found");
    if (!chatsStore.isAdmin(chat, clerkUserId)) {
      throw new RequestError("not-authorized", "Only admins can manage join requests");
    }

    const doc = await chatRequests()
      .get(requestId)
      .catch((e) => (isNotFound(e) ? null : Promise.reject(e)));
    if (!doc) throw new RequestError("not-found", "Join request not found");
    const joinDoc = parseDoc(JoinRequestDocSchema, doc, CHAT_REQUESTS, requestId);
    if (joinDoc.chatId !== chatId) {
      throw new RequestError("not-found", "Join request not found");
    }
    if (joinDoc.status !== "pending") {
      throw new RequestError("already-processed", "Join request already processed");
    }

    if (action === "accept") {
      const userId = joinDoc.userId;
      await chatRequests().insert(
        {
          ...joinDoc,
          status: "approved",
          updatedAt: new Date().toISOString(),
        } as Record<string, unknown>,
        requestId,
      );
      await chatsStore.addMember(chatId, userId, "member");
    } else {
      await chatRequests().insert(
        {
          ...joinDoc,
          status: "rejected",
          updatedAt: new Date().toISOString(),
        } as Record<string, unknown>,
        requestId,
      );
    }
    return { success: true };
  }
}

export const requestsStore = new RequestsStore();
