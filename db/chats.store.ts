// Firestore-backed chat store — phase 3 of the MongoDB → Firestore migration.
//
// Design:
//  - `chats/{chatId}` — chat meta (name, access, dmKey, lastMessage,
//    dictionary…). Group chats get auto IDs; **DMs use the dmKey as the doc
//    ID** (sorted `clerkIdA_clerkIdB`), which makes get-or-create atomic and
//    unique without an index.
//  - `chats/{chatId}/members/{userId}` — one doc per member (role, mute,
//    read-state). The chat list for a user is a single collectionGroup query.
//  - All user references are Clerk IDs (the end-state); the returned JSON is
//    shaped exactly like the current Mongoose `.populate()` output so the
//    client contract is unchanged.

import { FieldValue } from "firebase-admin/firestore";
import type { QueryDocumentSnapshot } from "firebase-admin/firestore";
import { firestore } from "./firestore.js";
import { getUserByClerkId } from "./users.store.js";
import { decryptMessage } from "../utils/ecryptHelper.js";

export type ChatAccess = "direct" | "private" | "public" | "protected";
export type ChatSendPolicy = "everyone" | "admins";
export type MemberRole = "owner" | "admin" | "member" | "guest";

/** One member of a chat, as returned to clients (mirrors populated JSON). */
export interface ChatParticipantView {
  user: {
    _id: string; // Clerk ID
    userId: string; // Clerk ID
    username: string;
    profileImageUrl: string;
  };
  role: MemberRole;
  mutedUntil: string | null;
  lastReadMessage: string | null;
  lastReadAt: string | null;
}

/** A chat as returned to clients (mirrors the Mongoose lean+populate shape). */
export interface ChatView {
  _id: string;
  name: string;
  access: ChatAccess;
  createdBy: string;
  inviteCode: string | null;
  dmKey: string | null;
  canSendMessages: ChatSendPolicy;
  lastMessage: string | null;
  lastMessageAt: string | null;
  createdAt: string;
  updatedAt: string;
  participants: ChatParticipantView[];
}

interface ChatDoc {
  name: string;
  access: ChatAccess;
  createdBy: string;
  inviteCode: string | null;
  dmKey: string | null;
  canSendMessages: ChatSendPolicy;
  lastMessage: string | null;
  lastMessageAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface MemberDoc {
  userId: string; // doc id = userId
  role: MemberRole;
  mutedUntil: Date | null;
  lastReadMessage: string | null;
  lastReadAt: Date | null;
  joinedAt: Date;
}

const chats = () => firestore().collection("chats");
const members = (chatId: string) => chats().doc(chatId).collection("members");

function dmKeyFor(a: string, b: string): string {
  return [a, b].sort().join("_");
}

async function chatDocData(chatId: string): Promise<ChatDoc | null> {
  const snap = await chats().doc(chatId).get();
  if (!snap.exists) return null;
  const d = snap.data()!;
  return {
    name: d.name ?? "",
    access: d.access ?? "public",
    createdBy: d.createdBy ?? "",
    inviteCode: d.inviteCode ?? null,
    dmKey: d.dmKey ?? null,
    canSendMessages: d.canSendMessages ?? "everyone",
    lastMessage: d.lastMessage ?? null,
    lastMessageAt: toDate(d.lastMessageAt),
    createdAt: toDate(d.createdAt),
    updatedAt: toDate(d.updatedAt),
  };
}

async function memberDocs(chatId: string): Promise<MemberDoc[]> {
  const snaps = await members(chatId).orderBy("joinedAt", "asc").get();
  return snaps.docs.map((s) => memberFromDoc(s));
}

function memberFromDoc(s: QueryDocumentSnapshot): MemberDoc {
  const d = s.data();
  return {
    userId: d.userId ?? s.id,
    role: d.role ?? "member",
    mutedUntil: d.mutedUntil ? toDate(d.mutedUntil) : null,
    lastReadMessage: d.lastReadMessage ?? null,
    lastReadAt: d.lastReadAt ? toDate(d.lastReadAt) : null,
    joinedAt: toDate(d.joinedAt),
  };
}

function toDate(v: unknown): Date {
  if (v instanceof Date) return v;
  if (v && typeof v === "object" && "toDate" in v) {
    return (v as { toDate(): Date }).toDate();
  }
  return new Date(0);
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/**
 * Builds the client-facing view of a chat: the chat doc + every member with
 * their user info (username, avatar) resolved from `users/`.
 */
export async function toChatView(chatId: string): Promise<ChatView | null> {
  const doc = await chatDocData(chatId);
  if (!doc) return null;
  const memberList = await memberDocs(chatId);

  const participants: ChatParticipantView[] = [];
  for (const m of memberList) {
    const user = await getUserByClerkId(m.userId);
    participants.push({
      user: {
        _id: m.userId,
        userId: m.userId,
        username: user?.username ?? "",
        profileImageUrl: user?.profileImageUrl ?? "",
      },
      role: m.role,
      mutedUntil: iso(m.mutedUntil),
      lastReadMessage: m.lastReadMessage,
      lastReadAt: iso(m.lastReadAt),
    });
  }

  return {
    _id: chatId,
    name: doc.name,
    access: doc.access,
    createdBy: doc.createdBy,
    inviteCode: doc.inviteCode ?? null,
    dmKey: doc.dmKey ?? null,
    canSendMessages: doc.canSendMessages,
    lastMessage: doc.lastMessage,
    lastMessageAt: iso(doc.lastMessageAt),
    createdAt: iso(doc.createdAt)!,
    updatedAt: iso(doc.updatedAt)!,
    participants,
  };
}

/** Fetches a chat view by id (chatId or DM key), or null. */
export async function getChatById(chatId: string): Promise<ChatView | null> {
  return toChatView(chatId);
}

/** All chats a user belongs to, newest first (mirrors getUserChats). */
export async function getUserChats(clerkId: string): Promise<ChatView[]> {
  // Note: collection-group queries can't filter by documentId() with a bare
  // id (it needs a full path), so we filter on the `userId` field instead.
  const snaps = await firestore()
    .collectionGroup("members")
    .where("userId", "==", clerkId)
    .get();

  const chatIds = [
    ...new Set(snaps.docs.map((s) => s.ref.parent.parent!.id)),
  ];
  const views = await Promise.all(chatIds.map((id) => toChatView(id)));
  views.sort(
    (a, b) => Date.parse(b!.createdAt) - Date.parse(a!.createdAt),
  );
  return views.filter((v): v is ChatView => v !== null);
}

/**
 * Creates a group chat with [creatorId] as owner and [memberIds] as members.
 * User IDs are Clerk IDs. Returns the created chat view.
 */
export async function createGroupChat({
  creatorId,
  name,
  memberIds,
  access = "public",
  canSendMessages = "everyone",
}: {
  creatorId: string;
  name: string;
  memberIds: string[];
  access?: Exclude<ChatAccess, "direct">;
  canSendMessages?: ChatSendPolicy;
}): Promise<ChatView> {
  const unique = [...new Set([creatorId, ...memberIds])];
  const now = FieldValue.serverTimestamp();
  const ref = chats().doc(); // auto id for group chats

  await firestore().runTransaction(async (tx) => {
    tx.set(ref, {
      name,
      access,
      createdBy: creatorId,
      canSendMessages,
      lastMessage: null,
      lastMessageAt: null,
      createdAt: now,
      updatedAt: now,
    });
    for (const userId of unique) {
      tx.set(ref.collection("members").doc(userId), {
        userId,
        role: userId === creatorId ? "owner" : "member",
        mutedUntil: null,
        lastReadMessage: null,
        lastReadAt: null,
        joinedAt: now,
      });
    }
  });

  return (await toChatView(ref.id))!;
}

/**
 * Gets (or atomically creates) the DM between two users. The doc ID is the
 * sorted dmKey, so concurrent calls converge on the same chat.
 */
export async function getOrCreateDM(
  userA: string,
  userB: string,
): Promise<ChatView> {
  const dmKey = dmKeyFor(userA, userB);
  const existing = await getChatById(dmKey);
  if (existing) return existing;

  const now = FieldValue.serverTimestamp();
  await firestore().runTransaction(async (tx) => {
    // Re-check inside the transaction: two racing callers must not both
    // create (one set() would clobber the other's, but with identical
    // content it's still wasteful — the check keeps semantics clean).
    const snap = await tx.get(chats().doc(dmKey));
    if (snap.exists) return;
    tx.set(chats().doc(dmKey), {
      name: "",
      access: "direct",
      createdBy: userA,
      dmKey,
      canSendMessages: "everyone",
      lastMessage: null,
      lastMessageAt: null,
      createdAt: now,
      updatedAt: now,
    });
    for (const userId of [userA, userB]) {
      tx.set(chats().doc(dmKey).collection("members").doc(userId), {
        userId,
        role: "member",
        mutedUntil: null,
        lastReadMessage: null,
        lastReadAt: null,
        joinedAt: now,
      });
    }
  });

  return (await toChatView(dmKey))!;
}

/** Returns just the DM chat id (creating it if needed). */
export async function getOrCreateDMIds(
  userA: string,
  userB: string,
): Promise<string> {
  const dmKey = dmKeyFor(userA, userB);
  const chat = await getChatById(dmKey);
  if (chat) return chat._id;
  await getOrCreateDM(userA, userB);
  return dmKey;
}

/** Creates (or returns) a DM for [userId] with each of [friendIds]. */
export async function getOrCreateDMs(
  userId: string,
  friendIds: string[],
): Promise<string[]> {
  return Promise.all(friendIds.map((f) => getOrCreateDMIds(userId, f)));
}

/** Finds a chat by exact name, or null (Firestore has no substring search). */
export async function getChatByName(name: string): Promise<ChatView | null> {
  const snaps = await chats().where("name", "==", name).limit(1).get();
  if (snaps.empty) return null;
  return toChatView(snaps.docs[0]!.id);
}

/** Room display name: DM → the other user's username; else the chat name. */
export async function getRoomName(
  chatId: string,
  viewerId?: string,
): Promise<string> {
  const chat = await getChatById(chatId);
  if (!chat) throw new Error("Chat not found");
  if (chat.access !== "direct") return chat.name || "Chat";
  const other = chat.participants.find((p) => p.user.userId !== viewerId);
  return other?.user.username || "DM Chat";
}

// ── Membership / permission helpers ─────────────────────────────────────

export function isUserInChat(chat: ChatView, clerkId: string): boolean {
  return chat.participants.some((p) => p.user.userId === clerkId);
}

export function isOwner(chat: ChatView, clerkId: string): boolean {
  return chat.participants.some(
    (p) => p.user.userId === clerkId && p.role === "owner",
  );
}

export function isAdmin(chat: ChatView, clerkId: string): boolean {
  return chat.participants.some(
    (p) => p.user.userId === clerkId && (p.role === "owner" || p.role === "admin"),
  );
}

export function canSendMessage(chat: ChatView, clerkId: string): boolean {
  const member = chat.participants.find((p) => p.user.userId === clerkId);
  if (!member) return false;
  if (member.role === "guest") return false;
  if (member.mutedUntil && Date.parse(member.mutedUntil) > Date.now()) {
    return false;
  }
  if (chat.canSendMessages === "admins" && member.role !== "admin" && member.role !== "owner") {
    return false;
  }
  return true;
}

/**
 * Marks the newest message as read for [clerkId] (mirrors makeAsRead).
 * Uses the chat doc's lastMessage fields, maintained by message creation.
 */
export async function makeAsRead(
  chatId: string,
  clerkId: string,
): Promise<{ updated: boolean; lastReadMessage: string | null }> {
  const chat = await chatDocData(chatId);
  if (!chat) throw new Error("Chat not found or user not a participant");
  if (!chat.lastMessage) {
    return { updated: false, lastReadMessage: null };
  }
  await members(chatId).doc(clerkId).update({
    lastReadMessage: chat.lastMessage,
    lastReadAt: FieldValue.serverTimestamp(),
  });
  return { updated: true, lastReadMessage: chat.lastMessage };
}

/**
 * Unread count for a member (messages after their last read that they
 * didn't author). Queries the Firestore `messages` collection — exercised
 * end-to-end once phase 4 (messages) lands.
 */
export async function getUnreadCountForUser(
  chatId: string,
  clerkId: string,
): Promise<number> {
  const member = await members(chatId).doc(clerkId).get();
  if (!member.exists) throw new Error("Chat not found or user not a participant");
  // Firestore can't order by message IDs the way Mongo ObjectIds do, so the
  // read cursor is the member's lastReadAt timestamp (set by makeAsRead).
  // `authorId !=` + `createdAt >` would be two inequalities (forbidden), so
  // unread = all messages after the cursor minus the user's own.
  const lastReadAt = (member.data()?.lastReadAt as unknown) ?? null;

  let allQ = firestore()
    .collection("messages")
    .where("chatId", "==", chatId)
    .where("isDeleted", "==", false);
  let ownQ = firestore()
    .collection("messages")
    .where("chatId", "==", chatId)
    .where("isDeleted", "==", false)
    .where("authorId", "==", clerkId);
  if (lastReadAt instanceof Date) {
    allQ = allQ.where("createdAt", ">", lastReadAt);
    ownQ = ownQ.where("createdAt", ">", lastReadAt);
  } else if (lastReadAt && typeof lastReadAt === "object" && "toDate" in lastReadAt) {
    const ts = (lastReadAt as { toDate(): Date }).toDate();
    allQ = allQ.where("createdAt", ">", ts);
    ownQ = ownQ.where("createdAt", ">", ts);
  }
  const [allSnap, ownSnap] = await Promise.all([allQ.count().get(), ownQ.count().get()]);
  return allSnap.data().count - ownSnap.data().count;
}

// ── Route-facing operations (phase 7 cutover) ───────────────────────────

/** Short label shown in the chat list for media messages without a caption. */
function mediaPreviewLabel(contentType?: string): string {
  switch (contentType) {
    case "image":
      return "📷 Photo";
    case "video":
      return "🎬 Video";
    case "file":
      return "📎 File";
    default:
      return "📎 Attachment";
  }
}

/** Decrypts a stored message's preview text (mirrors the /chats/all route). */
function decryptPreview(d: {
  contentType?: string;
  content?: string;
  caption?: string | null;
  iv?: string | null;
  authTag?: string | null;
}): string {
  const isText = d.contentType === "text" || d.contentType === "system";
  // Media messages carry no ciphertext unless they have a caption, so there
  // is nothing to decrypt — show a friendly label instead of a blank preview.
  if (!d.iv || !d.authTag) {
    return isText ? "" : mediaPreviewLabel(d.contentType);
  }
  const cipher = isText ? d.content ?? "" : d.caption ?? "";
  try {
    const decrypted = decryptMessage({
      content: cipher,
      iv: d.iv,
      authTag: d.authTag,
    });
    if (decrypted.trim()) return decrypted;
  } catch {
    return "[Unable to decrypt message]";
  }
  return mediaPreviewLabel(d.contentType);
}

/**
 * The `/chats/all` shape: every chat for [clerkId] with a decrypted
 * last-message preview, unread count, and the group-vs-DM fields — exactly
 * what the Mongo route formatted by hand.
 */
export async function getChatSummaries(clerkId: string): Promise<unknown[]> {
  const views = await getUserChats(clerkId);
  views.sort(
    (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
  );

  const out: unknown[] = [];
  for (const chat of views) {
    const base: Record<string, unknown> = {
      _id: chat._id,
      name: chat.name || null,
      access: chat.access,
      unreadCount: await getUnreadCountForUser(chat._id, clerkId),
      updatedAt: chat.updatedAt,
      lastMessage: null,
    };

    if (chat.lastMessage) {
      const msgSnap = await firestore()
        .collection("messages")
        .doc(chat.lastMessage)
        .get();
      if (msgSnap.exists) {
        const m = msgSnap.data()!;
        const author = await getUserByClerkId(m.authorId as string);
        base.lastMessage = {
          content: decryptPreview({
            contentType: m.contentType,
            content: m.content,
            caption: m.caption,
            iv: m.iv,
            authTag: m.authTag,
          }),
          contentType: m.contentType,
          // Raw media URL so clients can render a thumbnail in the chat
          // list (text/system messages have no URL).
          mediaUrl:
            m.contentType !== "text" && m.contentType !== "system"
              ? m.content ?? null
              : null,
          sentAt: iso(toDate(m.createdAt)),
          senderId: author?.username ?? "",
        };
      }
    }

    if (chat.access !== "direct") {
      out.push({
        ...base,
        participantCount: chat.participants.length,
        previewMembers: chat.participants
          .slice(0, 3)
          .map((p) => p.user.username || "User"),
      });
    } else {
      const other = chat.participants.find((p) => p.user.userId !== clerkId);
      out.push({
        ...base,
        otherUser: other
          ? {
              clerkId: other.user.userId,
              name: other.user.username || "User",
              imageUrl: other.user.profileImageUrl || null,
            }
          : null,
      });
    }
  }
  return out;
}

/**
 * `/chats/search` — public/protected rooms matching [q] (prefix match on
 * the lowercased name; Firestore has no substring search) that the user
 * hasn't joined, with `isRequested` set for protected rooms the user
 * already asked to join.
 */
export async function searchChats(
  q: string,
  clerkId: string,
): Promise<
  {
    chatId: string;
    name: string;
    access: ChatAccess;
    participantCount: number;
    isRequested?: boolean;
  }[]
> {
  const term = q.trim().toLowerCase();
  const snaps = await chats()
    .where("access", "in", ["public", "protected"])
    .limit(30)
    .get();

  const out: {
    chatId: string;
    name: string;
    access: ChatAccess;
    participantCount: number;
    isRequested?: boolean;
  }[] = [];
  for (const s of snaps.docs) {
    const d = s.data();
    const name = (d.name as string) ?? "";
    if (!name.toLowerCase().startsWith(term)) continue;
    const view = await toChatView(s.id);
    if (!view) continue;
    if (view.participants.some((p) => p.user.userId === clerkId)) continue;
    const entry: {
      chatId: string;
      name: string;
      access: ChatAccess;
      participantCount: number;
      isRequested?: boolean;
    } = {
      chatId: s.id,
      name,
      access: view.access,
      participantCount: view.participants.length,
    };
    if (view.access === "protected") {
      const reqSnap = await firestore()
        .collection("chatRequests")
        .doc(`${s.id}_${clerkId}`)
        .get();
      entry.isRequested =
        reqSnap.exists && reqSnap.data()?.status === "pending";
    }
    out.push(entry);
    if (out.length >= 10) break;
  }
  return out;
}

/** Adds a member to a chat (join / invite / auto-join). */
export async function addMember(
  chatId: string,
  clerkId: string,
  role: MemberRole = "member",
): Promise<void> {
  await members(chatId).doc(clerkId).set({
    userId: clerkId,
    role,
    mutedUntil: null,
    lastReadMessage: null,
    lastReadAt: null,
    joinedAt: FieldValue.serverTimestamp(),
  });
}

/** Removes a member from a chat (leave / kick). */
export async function removeMember(
  chatId: string,
  clerkId: string,
): Promise<void> {
  await members(chatId).doc(clerkId).delete();
}

/** Updates a member's role (owner transfer on leave). */
export async function setMemberRole(
  chatId: string,
  clerkId: string,
  role: MemberRole,
): Promise<void> {
  await members(chatId).doc(clerkId).update({ role });
}

/** Renames a chat (admin only). Returns the updated view. */
export async function renameChat(
  chatId: string,
  name: string,
): Promise<ChatView> {
  await chats().doc(chatId).update({
    name,
    updatedAt: FieldValue.serverTimestamp(),
  });
  return (await toChatView(chatId))!;
}

/** Updates access + optional invite code (admin only). */
export async function updateChatAccess(
  chatId: string,
  access: Exclude<ChatAccess, "direct">,
  inviteCode?: string,
): Promise<ChatView> {
  const patch: Record<string, unknown> = {
    access,
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (inviteCode !== undefined) patch.inviteCode = inviteCode || null;
  await chats().doc(chatId).update(patch);
  return (await toChatView(chatId))!;
}

/** Updates the send policy (admin only). */
export async function updateChatSendPolicy(
  chatId: string,
  canSendMessages: ChatSendPolicy,
): Promise<ChatView> {
  await chats().doc(chatId).update({
    canSendMessages,
    updatedAt: FieldValue.serverTimestamp(),
  });
  return (await toChatView(chatId))!;
}

/** Deletes a chat (empty-room cleanup on leave). */
export async function deleteChat(chatId: string): Promise<void> {
  const memberSnaps = await members(chatId).get();
  const batch = firestore().batch();
  for (const s of memberSnaps.docs) batch.delete(s.ref);
  batch.delete(chats().doc(chatId));
  await batch.commit();
}

/** Number of chats both users share (for user profiles). */
export async function getSharedRoomCount(
  a: string,
  b: string,
): Promise<number> {
  const [aSnaps, bSnaps] = await Promise.all([
    firestore().collectionGroup("members").where("userId", "==", a).get(),
    firestore().collectionGroup("members").where("userId", "==", b).get(),
  ]);
  const aIds = new Set(aSnaps.docs.map((s) => s.ref.parent.parent!.id));
  const bIds = new Set(bSnaps.docs.map((s) => s.ref.parent.parent!.id));
  let count = 0;
  for (const id of aIds) if (bIds.has(id)) count++;
  return count;
}
