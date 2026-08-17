// CouchDB-backed chat store (migration from Firestore — see tasks.md).
// Replaces the Firestore implementation in place with the same exported
// functions/types, so routes, services and smoke scripts are unchanged.
//
// Design:
//  - `chat_chats/{chatId}` — chat meta (name, access, dmKey, lastMessage,
//    dictionary…). Group chats get a `crypto.randomUUID()` id; **DMs use the
//    dmKey as the doc ID** (sorted `clerkIdA_clerkIdB`), which makes
//    get-or-create atomic (PUT → 409 = exists) and unique without an index.
//  - `chat_members/{chatId:userId}` — one doc per member (role, mute,
//    read-state). A chat's members = `_all_docs` range scan on the `chatId:`
//    prefix; a user's chat list = Mango query on the `by-userId` index.
//  - All user references are Clerk IDs; the returned JSON is shaped exactly
//    like the old Mongoose `.populate()` output so the client contract is
//    unchanged.

import { randomUUID } from "node:crypto";
import { couch } from "./couch.js";
import type { ChatDoc, MemberDoc } from "./schema.js";
import { ChatDocSchema, MemberDocSchema, isNotFound, parseDoc } from "./schema.js";
import { usersStore } from "./users.store.js";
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

const CHATS = "chat_chats";
const MEMBERS = "chat_members";

const chats = () => couch().db.use(CHATS);
const members = () => couch().db.use(MEMBERS);

function dmKeyFor(a: string, b: string): string {
  return [a, b].sort().join("_");
}

function isConflict(err: unknown): boolean {
  const e = err as { statusCode?: number; error?: string };
  return e?.statusCode === 409 || e?.error === "conflict";
}

/** Casts a nano doc to a plain record (nano types are generically typed). */
function asRecord<T = unknown>(doc: unknown): Record<string, T> {
  return doc as unknown as Record<string, T>;
}

/** Reads the chat doc, or null. */
async function chatDocData(chatId: string): Promise<ChatDoc | null> {
  const doc = await chats()
    .get(chatId)
    .catch((e) => (isNotFound(e) ? null : Promise.reject(e)));
  if (!doc) return null;
  return parseDoc(ChatDocSchema, doc, CHATS, chatId);
}

/**
 * All member docs of a chat via an `_all_docs` range scan on the
 * `chatId:` doc-id prefix, oldest-joined first.
 */
async function memberDocs(chatId: string): Promise<MemberDoc[]> {
  const res = await members().list({
    startkey: `${chatId}:`,
    endkey: `${chatId}:\ufff0`,
    include_docs: true,
  });
  const out: MemberDoc[] = [];
  for (const row of res.rows) {
    if (!row.doc) continue;
    out.push(parseDoc(MemberDocSchema, row.doc, MEMBERS, row.id));
  }
  out.sort((a, b) => a.joinedAt.localeCompare(b.joinedAt));
  return out;
}

/**
 * Builds the client-facing view of a chat: the chat doc + every member with
 * their user info (username, avatar) resolved from `chat_users/`.
 */
export class ChatsStore {
  async toChatView(chatId: string): Promise<ChatView | null> {
  const doc = await chatDocData(chatId);
  if (!doc) return null;
  const memberList = await memberDocs(chatId);

  const participants: ChatParticipantView[] = [];
  for (const m of memberList) {
    const user = await usersStore.getUserByClerkId(m.userId);
    participants.push({
      user: {
        _id: m.userId,
        userId: m.userId,
        username: user?.username ?? "",
        profileImageUrl: user?.profileImageUrl ?? "",
      },
      role: m.role,
      mutedUntil: m.mutedUntil,
      lastReadMessage: m.lastReadMessage,
      lastReadAt: m.lastReadAt,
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
    lastMessageAt: doc.lastMessageAt,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    participants,
  };
}

/** Fetches a chat view by id (chatId or DM key), or null. */
  async getChatById(chatId: string): Promise<ChatView | null> {
  return this.toChatView(chatId);
}

/** All chats a user belongs to, newest first (mirrors getUserChats). */
  async getUserChats(clerkId: string): Promise<ChatView[]> {
  // Chat list via the `by-userId` Mango index on chat_members.
  const res = await members().find({
    selector: { userId: clerkId },
    fields: ["chatId"],
    use_index: "by-userId",
  });

  const chatIds = [
    ...new Set(
      res.docs
        .map((d) => asRecord(d).chatId as string | undefined)
        .filter((c): c is string => typeof c === "string"),
    ),
  ];
  const views = await Promise.all(chatIds.map((id) => this.toChatView(id)));
  views.sort((a, b) => Date.parse(b!.createdAt) - Date.parse(a!.createdAt));
  return views.filter((v): v is ChatView => v !== null);
}

/**
 * Creates a group chat with [creatorId] as owner and [memberIds] as members.
 * User IDs are Clerk IDs. Returns the created chat view.
 */
  async createGroupChat({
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
  const chatId = randomUUID();
  const now = new Date().toISOString();

  await chats().insert(
    {
      name,
      access,
      createdBy: creatorId,
      inviteCode: null,
      dmKey: null,
      canSendMessages,
      lastMessage: null,
      lastMessageAt: null,
      createdAt: now,
      updatedAt: now,
    } as Record<string, unknown>,
    chatId,
  );

  for (const userId of unique) {
    await members()
      .insert(
        {
          chatId,
          userId,
          role: userId === creatorId ? "owner" : "member",
          mutedUntil: null,
          lastReadMessage: null,
          lastReadAt: null,
          joinedAt: now,
        } as Record<string, unknown>,
        `${chatId}:${userId}`,
      )
      .catch((err) => {
        // Idempotent member writes: a duplicate doc is fine.
        if (!isConflict(err)) throw err;
      });
  }

  return (await this.toChatView(chatId))!;
}

/**
 * Gets (or atomically creates) the DM between two users. The doc ID is the
 * sorted dmKey, so concurrent calls converge on the same chat (PUT → 409 =
 * already exists → read).
 */
  async getOrCreateDM(
  userA: string,
  userB: string,
): Promise<ChatView> {
  const dmKey = dmKeyFor(userA, userB);
  const existing = await this.getChatById(dmKey);
  if (existing) return existing;

  const now = new Date().toISOString();
  try {
    await chats().insert(
      {
        name: "",
        access: "direct",
        createdBy: userA,
        inviteCode: null,
        dmKey,
        canSendMessages: "everyone",
        lastMessage: null,
        lastMessageAt: null,
        createdAt: now,
        updatedAt: now,
      } as Record<string, unknown>,
      dmKey,
    );
  } catch (err) {
    if (!isConflict(err)) throw err;
    // Lost the race — the chat already exists.
  }

  for (const userId of [userA, userB]) {
    await members()
      .insert(
        {
          chatId: dmKey,
          userId,
          role: "member",
          mutedUntil: null,
          lastReadMessage: null,
          lastReadAt: null,
          joinedAt: now,
        } as Record<string, unknown>,
        `${dmKey}:${userId}`,
      )
      .catch((err) => {
        if (!isConflict(err)) throw err;
      });
  }

  return (await this.toChatView(dmKey))!;
}

/** Returns just the DM chat id (creating it if needed). */
  async getOrCreateDMIds(
  userA: string,
  userB: string,
): Promise<string> {
  const dmKey = dmKeyFor(userA, userB);
  const chat = await this.getChatById(dmKey);
  if (chat) return chat._id;
  await this.getOrCreateDM(userA, userB);
  return dmKey;
}

/** Creates (or returns) a DM for [userId] with each of [friendIds]. */
  async getOrCreateDMs(
  userId: string,
  friendIds: string[],
): Promise<string[]> {
  return Promise.all(friendIds.map((f) => this.getOrCreateDMIds(userId, f)));
}

/** Finds a chat by exact name, or null (via the `by-name` Mango index). */
  async getChatByName(name: string): Promise<ChatView | null> {
  const res = await chats().find({
    selector: { name },
    limit: 1,
    use_index: "by-name",
  });
  if (res.docs.length === 0) return null;
  return this.toChatView(res.docs[0]!._id);
}

/** Room display name: DM → the other user's username; else the chat name. */
  async getRoomName(
  chatId: string,
  viewerId?: string,
): Promise<string> {
  const chat = await this.getChatById(chatId);
  if (!chat) throw new Error("Chat not found");
  if (chat.access !== "direct") return chat.name || "Chat";
  const other = chat.participants.find((p) => p.user.userId !== viewerId);
  return other?.user.username || "DM Chat";
}

// ── Membership / permission helpers ─────────────────────────────────────

  isUserInChat(chat: ChatView, clerkId: string): boolean {
  return chat.participants.some((p) => p.user.userId === clerkId);
}

  isOwner(chat: ChatView, clerkId: string): boolean {
  return chat.participants.some(
    (p) => p.user.userId === clerkId && p.role === "owner",
  );
}

  isAdmin(chat: ChatView, clerkId: string): boolean {
  return chat.participants.some(
    (p) => p.user.userId === clerkId && (p.role === "owner" || p.role === "admin"),
  );
}

  canSendMessage(chat: ChatView, clerkId: string): boolean {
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
  async makeAsRead(
  chatId: string,
  clerkId: string,
): Promise<{ updated: boolean; lastReadMessage: string | null }> {
  const chat = await chatDocData(chatId);
  if (!chat) throw new Error("Chat not found or user not a participant");
  if (!chat.lastMessage) {
    return { updated: false, lastReadMessage: null };
  }
  const memberId = `${chatId}:${clerkId}`;
  const doc = await members().get(memberId).catch(() => null);
  if (!doc) throw new Error("Chat not found or user not a participant");
  await members().insert(
    {
      ...asRecord(doc),
      lastReadMessage: chat.lastMessage,
      lastReadAt: new Date().toISOString(),
    } as Record<string, unknown>,
    memberId,
  );
  return { updated: true, lastReadMessage: chat.lastMessage };
}

/**
 * Unread count for a member (messages after their last read that they
 * didn't author). Two minimal Mango queries (id-only) on `chat_messages`
 * via the `by-chat-created` index, minus the user's own messages.
 */
  async getUnreadCountForUser(
  chatId: string,
  clerkId: string,
): Promise<number> {
  const member = await members()
    .get(`${chatId}:${clerkId}`)
    .catch(() => null);
  if (!member) throw new Error("Chat not found or user not a participant");

  const lastReadAt = asRecord(member).lastReadAt as string | null;
  const msgDb = couch().db.use("chat_messages");
  const baseSelector = {
    chatId,
    isDeleted: false,
    ...(lastReadAt ? { createdAt: { $gt: lastReadAt } } : {}),
  };

  const [allRes, ownRes] = await Promise.all([
    msgDb.find({
      selector: baseSelector,
      fields: ["_id"],
      limit: 100000,
      use_index: "by-chat-created",
    }),
    msgDb.find({
      selector: { ...baseSelector, authorId: clerkId },
      fields: ["_id"],
      limit: 100000,
      use_index: "by-chat-created",
    }),
  ]);
  return allRes.docs.length - ownRes.docs.length;
}

// ── Route-facing operations (phase 7 cutover) ───────────────────────────

/** Short label shown in the chat list for media messages without a caption. */
  mediaPreviewLabel(contentType?: string): string {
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
  decryptPreview(d: {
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
    return isText ? "" : this.mediaPreviewLabel(d.contentType);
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
  return this.mediaPreviewLabel(d.contentType);
}

/**
 * The `/chats/all` shape: every chat for [clerkId] with a decrypted
 * last-message preview, unread count, and the group-vs-DM fields — exactly
 * what the old Mongo route formatted by hand.
 */
  async getChatSummaries(clerkId: string): Promise<unknown[]> {
  const views = await this.getUserChats(clerkId);
  views.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  const out: unknown[] = [];
  for (const chat of views) {
    const base: Record<string, unknown> = {
      _id: chat._id,
      name: chat.name || null,
      access: chat.access,
      unreadCount: await this.getUnreadCountForUser(chat._id, clerkId),
      updatedAt: chat.updatedAt,
      lastMessage: null,
    };

    if (chat.lastMessage) {
      const msgDoc = await couch()
        .db.use("chat_messages")
        .get(chat.lastMessage)
        .catch(() => null);
      if (msgDoc) {
        const m = asRecord(msgDoc);
        const author = await usersStore.getUserByClerkId((m.authorId as string) ?? "");
        const preview = this.decryptPreview({
          ...(m.contentType !== undefined ? { contentType: m.contentType as string } : {}),
          ...(m.content !== undefined ? { content: m.content as string } : {}),
          caption: (m.caption as string | null) ?? null,
          iv: (m.iv as string | null) ?? null,
          authTag: (m.authTag as string | null) ?? null,
        });
        base.lastMessage = {
          content: preview,
          contentType: m.contentType,
          // Raw media URL so clients can render a thumbnail in the chat
          // list (text/system messages have no URL).
          mediaUrl:
            m.contentType !== "text" && m.contentType !== "system"
              ? (m.content as string) ?? null
              : null,
          sentAt: (m.createdAt as string) ?? null,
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
 * the lowercased name; no substring search) that the user hasn't joined,
 * with `isRequested` set for protected rooms the user already asked to join.
 */
  async searchChats(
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
  const res = await chats().find({
    selector: { access: { $in: ["public", "protected"] } },
    limit: 30,
    use_index: "by-access",
  });

  const out: {
    chatId: string;
    name: string;
    access: ChatAccess;
    participantCount: number;
    isRequested?: boolean;
  }[] = [];
  for (const d of res.docs) {
    const chatId = d._id;
    const name = (asRecord(d).name as string | undefined) ?? "";
    if (!name.toLowerCase().startsWith(term)) continue;
    const view = await this.toChatView(chatId);
    if (!view) continue;
    if (view.participants.some((p) => p.user.userId === clerkId)) continue;
    const entry: {
      chatId: string;
      name: string;
      access: ChatAccess;
      participantCount: number;
      isRequested?: boolean;
    } = {
      chatId,
      name,
      access: view.access,
      participantCount: view.participants.length,
    };
    if (view.access === "protected") {
      const reqDoc = await couch()
        .db.use("chat_chatrequests")
        .get(`${chatId}_${clerkId}`)
        .catch(() => null);
      entry.isRequested =
        !!reqDoc && asRecord(reqDoc).status === "pending";
    }
    out.push(entry);
    if (out.length >= 10) break;
  }
  return out;
}

/** Adds a member to a chat (join / invite / auto-join). */
  async addMember(
  chatId: string,
  clerkId: string,
  role: MemberRole = "member",
): Promise<void> {
  const memberId = `${chatId}:${clerkId}`;
  const existing = await members().get(memberId).catch(() => null);
  const now = new Date().toISOString();
  const base = {
    chatId,
    userId: clerkId,
    role,
    mutedUntil: null,
    lastReadMessage: null,
    lastReadAt: null,
    joinedAt: existing ? (asRecord(existing).joinedAt as string) ?? now : now,
  };
  if (existing) {
    await members().insert(
      { ...asRecord(existing), ...base } as Record<string, unknown>,
      memberId,
    );
  } else {
    await members().insert(base as Record<string, unknown>, memberId);
  }
}

/** Removes a member from a chat (leave / kick). */
  async removeMember(
  chatId: string,
  clerkId: string,
): Promise<void> {
  const memberId = `${chatId}:${clerkId}`;
  const doc = await members().get(memberId).catch(() => null);
  if (!doc) return;
  await members().destroy(memberId, (doc as { _rev: string })._rev);
}

/** Updates a member's role (owner transfer on leave). */
  async setMemberRole(
  chatId: string,
  clerkId: string,
  role: MemberRole,
): Promise<void> {
  const memberId = `${chatId}:${clerkId}`;
  const doc = await members().get(memberId).catch(() => null);
  if (!doc) throw new Error("Member not found");
  await members().insert(
    { ...asRecord(doc), role } as Record<string, unknown>,
    memberId,
  );
}

/** RMW on a chat doc: read → patch → PUT with _rev, retrying on conflict. */
  async patchChat(
  chatId: string,
  patch: Record<string, unknown>,
): Promise<ChatView> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = await chats().get(chatId).catch(() => null);
    if (!doc) throw new Error("Chat not found");
    const merged = {
      ...asRecord(doc),
      ...patch,
    } as Record<string, unknown>;
    try {
      await chats().insert(merged, chatId);
      return (await this.toChatView(chatId))!;
    } catch (err) {
      if (!isConflict(err)) throw err;
    }
  }
  throw new Error(`Could not update chat ${chatId}: too many conflicts`);
}

/** Renames a chat (admin only). Returns the updated view. */
  async renameChat(
  chatId: string,
  name: string,
): Promise<ChatView> {
  return this.patchChat(chatId, {
    name,
    updatedAt: new Date().toISOString(),
  });
}

/** Updates access + optional invite code (admin only). */
  async updateChatAccess(
  chatId: string,
  access: Exclude<ChatAccess, "direct">,
  inviteCode?: string,
): Promise<ChatView> {
  const patch: Record<string, unknown> = {
    access,
    updatedAt: new Date().toISOString(),
  };
  if (inviteCode !== undefined) patch.inviteCode = inviteCode || null;
  return this.patchChat(chatId, patch);
}

/** Updates the send policy (admin only). */
  async updateChatSendPolicy(
  chatId: string,
  canSendMessages: ChatSendPolicy,
): Promise<ChatView> {
  return this.patchChat(chatId, {
    canSendMessages,
    updatedAt: new Date().toISOString(),
  });
}

/** Deletes a chat (empty-room cleanup on leave). */
  async deleteChat(chatId: string): Promise<void> {
  const res = await members().list({
    startkey: `${chatId}:`,
    endkey: `${chatId}:\ufff0`,
    include_docs: true,
  });
  const deletes = res.rows
    .filter((r) => r.doc)
    .map((r) => ({
      _id: r.id,
      _rev: (r.doc as { _rev: string })._rev,
      _deleted: true,
    }));
  if (deletes.length > 0) {
    await members().bulk({ docs: deletes });
  }
  const chatDoc = await chats().get(chatId).catch(() => null);
  if (chatDoc) {
    await chats().destroy(chatId, (chatDoc as { _rev: string })._rev);
  }
}

/** Number of chats both users share (for user profiles). */
  async getSharedRoomCount(
  a: string,
  b: string,
): Promise<number> {
  const [aRes, bRes] = await Promise.all([
    members().find({ selector: { userId: a }, fields: ["chatId"], use_index: "by-userId" }),
    members().find({ selector: { userId: b }, fields: ["chatId"], use_index: "by-userId" }),
  ]);
  const aIds = new Set(
    aRes.docs.map((d) => asRecord(d).chatId as string | undefined).filter((c): c is string => typeof c === "string"),
  );
  const bIds = new Set(
    bRes.docs.map((d) => asRecord(d).chatId as string | undefined).filter((c): c is string => typeof c === "string"),
  );
  let count = 0;
  for (const id of aIds) if (bIds.has(id)) count++;
  return count;
  }
}

export const chatsStore = new ChatsStore();
