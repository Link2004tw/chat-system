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
import * as cache from "./cache.js";
import { asRecord, isConflict, retryOnConflict } from "./db-util.js";
import type { ChatDoc, MemberDoc } from "./schema.js";
import { ChatDocSchema, MemberDocSchema, isNotFound, parseDoc } from "./schema.js";
import { usersStore } from "./users.store.js";
import { decryptMessage } from "../utils/encryptHelper.js";
import { deleteCloudinaryResources } from "../services/cloudinary.service.js";
import { mediaPreviewLabel } from "../utils/media-preview.js";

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
  /** Self-mute expiry (notifications-only mute); null = not muted. */
  selfMutedUntil: string | null;
  /** Computed convenience flag: self-mute active right now. */
  mutedByUser: boolean;
  lastReadMessage: string | null;
  lastReadAt: string | null;
}

/** A chat as returned to clients (mirrors the Mongoose lean+populate shape). */
export interface ChatView {
  _id: string;
  name: string;
  description: string;
  access: ChatAccess;
  createdBy: string;
  inviteCode: string | null;
  dmKey: string | null;
  pictureUrl: string | null;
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

/** True when a self-mute expiry timestamp is set and still in the future. */
function isSelfMutedNow(until: string | null | undefined): boolean {
  if (!until) return false;
  const t = Date.parse(until);
  return Number.isFinite(t) && t > Date.now();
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
    // Read-through: a cached ChatView is authoritative until invalidated by a
    // membership/chat write (TTL 2 min is the safety net for any miss).
    const cached = await cache.getChatCached<ChatView>(chatId);
    if (cached) return cached;

    const doc = await chatDocData(chatId);
    if (!doc) return null;
    const memberList = await memberDocs(chatId);

    const participants: ChatParticipantView[] = [];
    for (const m of memberList) {
      const user = await usersStore.getUserPublicProfile(m.userId);
      participants.push({
        user: {
          _id: m.userId,
          userId: m.userId,
          username: user?.username ?? "",
          profileImageUrl: user?.profileImageUrl ?? "",
        },
        role: m.role,
        mutedUntil: m.mutedUntil,
        selfMutedUntil: m.selfMutedUntil ?? null,
        mutedByUser: isSelfMutedNow(m.selfMutedUntil),
        lastReadMessage: m.lastReadMessage,
        lastReadAt: m.lastReadAt,
      });
    }

    const view: ChatView = {
      _id: chatId,
      name: doc.name,
      description: doc.description ?? "",
      access: doc.access,
      createdBy: doc.createdBy,
      inviteCode: doc.inviteCode ?? null,
      dmKey: doc.dmKey ?? null,
      pictureUrl: doc.pictureUrl ?? null,
      canSendMessages: doc.canSendMessages,
      lastMessage: doc.lastMessage,
      lastMessageAt: doc.lastMessageAt,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      participants,
    };
    await cache.cacheChat(chatId, view);
    return view;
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
    description = "",
    memberIds,
    access = "public",
    canSendMessages = "everyone",
  }: {
    creatorId: string;
    name: string;
    description?: string;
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
        description: description.trim(),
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
  async getOrCreateDM(userA: string, userB: string): Promise<ChatView> {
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
  async getOrCreateDMIds(userA: string, userB: string): Promise<string> {
    const dmKey = dmKeyFor(userA, userB);
    const chat = await this.getChatById(dmKey);
    if (chat) return chat._id;
    await this.getOrCreateDM(userA, userB);
    return dmKey;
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
  async getRoomName(chatId: string, viewerId?: string): Promise<string> {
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
    return chat.participants.some((p) => p.user.userId === clerkId && p.role === "owner");
  }

  isAdmin(chat: ChatView, clerkId: string): boolean {
    return chat.participants.some(
      (p) => p.user.userId === clerkId && (p.role === "owner" || p.role === "admin"),
    );
  }

  canSendMessage(chat: ChatView, clerkId: string): boolean {
    return this.sendMessageDeniedReason(chat, clerkId) === null;
  }

  /**
   * Returns null if [clerkId] may post to [chat], otherwise a human-readable
   * reason. Enforces membership, guest role, mute, and the read-only
   * (`canSendMessages: "admins"`) room policy.
   */
  sendMessageDeniedReason(chat: ChatView, clerkId: string): string | null {
    const member = chat.participants.find((p) => p.user.userId === clerkId);
    if (!member) return "You're not a member of this chat";
    if (member.role === "guest") return "Guests can't send messages in this chat";
    if (member.mutedUntil && Date.parse(member.mutedUntil) > Date.now()) {
      return "You're muted in this chat";
    }
    if (chat.canSendMessages === "admins" && member.role !== "admin" && member.role !== "owner") {
      return "Only admins can send messages in this chat";
    }
    return null;
  }

  /**
   * Fresh-state send gate for long-lived socket connections. Re-reads the
   * chat through the ChatView cache — coherent, because every membership /
   * policy write goes through patchChat which invalidates it — so changes
   * made mid-session (unfriend lock, kicks, mutes, send-policy flips) apply
   * to open sockets immediately instead of at their next reconnect.
   *
   * Defense-in-depth for `direct` chats: also requires the pair to still be
   * friends right now, so a DM that somehow escaped the unfriend lock (e.g.
   * data predating it) can never become an ex-friend write path.
   */
  async sendMessageDeniedReasonLive(chatId: string, clerkId: string): Promise<string | null> {
    const chat = await this.getChatById(chatId);
    if (!chat) return "You're not a member of this chat";
    const reason = this.sendMessageDeniedReason(chat, clerkId);
    if (reason) return reason;
    if (chat.access === "direct") {
      const other = chat.participants.find((p) => p.user.userId !== clerkId);
      if (other) {
        if (!(await usersStore.isFriend(clerkId, other.user.userId))) {
          return "You must be friends to send messages in this chat";
        }
        // Blocks silence existing DMs too — either direction counts.
        if (
          (await usersStore.isBlocked(clerkId, other.user.userId)) ||
          (await usersStore.isBlocked(other.user.userId, clerkId))
        ) {
          return "You can't send messages in this chat";
        }
      }
    }
    return null;
  }

  /** The existing DM between two users, or null (never creates one). */
  async findDM(userA: string, userB: string): Promise<ChatView | null> {
    return this.getChatById(dmKeyFor(userA, userB));
  }

  /**
   * Self-healing lock for legacy direct chats: DMs that predate the
   * unfriend-lock (or escaped it via a partial removeFriend failure, or were
   * silenced by neither friend- nor block-locks) still carry
   * `canSendMessages: "everyone"`, which makes clients render an enabled
   * input even though the runtime gate denies sends. Called when a member
   * reads the chat: if the pair is not currently connected — friends both
   * ways and no block either way — the policy flips to `"admins"`
   * permanently. Returns true when it just locked (caller broadcasts).
   */
  async ensureDirectChatSendPolicy(chat: ChatView): Promise<boolean> {
    if (chat.access !== "direct" || chat.canSendMessages !== "everyone") return false;
    const [a, b] = chat.participants.map((p) => p.user.userId);
    if (!a || !b || a === b) return false;
    const connected =
      (await usersStore.isFriend(a, b)) &&
      (await usersStore.isFriend(b, a)) &&
      !(await usersStore.isBlocked(a, b)) &&
      !(await usersStore.isBlocked(b, a));
    if (connected) return false;
    await this.updateChatSendPolicy(chat._id, "admins");
    return true;
  }

  /**
   * Marks the newest message as read for [clerkId] (mirrors makeAsRead).
   * Uses the chat doc's lastMessage fields, maintained by message creation.
   *
   * The member-doc write is an RMW with conflict retry — concurrent read
   * acks (socket "read" vs chat-list tap) would otherwise 409 on a stale
   * `_rev`. A retry may overwrite a *newer* cursor set between attempts by
   * [advanceReadCursor]; acceptable here since both write "read up to
   * latest" for the same user's newest message.
   */
  async makeAsRead(
    chatId: string,
    clerkId: string,
  ): Promise<{ updated: boolean; lastReadMessage: string | null }> {
    const chat = await chatDocData(chatId);
    if (!chat) throw new Error("Chat not found or user not a participant");
    const lastMessage = chat.lastMessage;
    if (!lastMessage) {
      return { updated: false, lastReadMessage: null };
    }
    const memberId = `${chatId}:${clerkId}`;
    return retryOnConflict(`member ${memberId}`, async () => {
      const doc = await members()
        .get(memberId)
        .catch(() => null);
      if (!doc) throw new Error("Chat not found or user not a participant");
      await members().insert(
        {
          ...asRecord(doc),
          lastReadMessage: lastMessage,
          lastReadAt: new Date().toISOString(),
        } as Record<string, unknown>,
        memberId,
      );
      // The member's read cursor is part of the ChatView; their unread count
      // changed too (invalidateChat also busts the chat's unread keys).
      await Promise.all([cache.invalidateChat(chatId), cache.invalidateUnreadUser(chatId, clerkId)]);
      return { updated: true, lastReadMessage: lastMessage };
    }) as Promise<{ updated: boolean; lastReadMessage: string | null }>;
  }

  /**
   * Read-receipt cursor: moves the member's read position forward to a
   * specific message (id + createdAt). Forward-only — an ack older than the
   * current cursor is a no-op, so out-of-order room acks never regress the
   * cursor. The chat-list tap-to-read path keeps using [makeAsRead]; both
   * write the same member fields.
   */
  async advanceReadCursor(
    chatId: string,
    clerkId: string,
    messageId: string,
    createdAt: string,
  ): Promise<{
    updated: boolean;
    lastReadMessage: string | null;
    lastReadAt: string | null;
  }> {
    const memberId = `${chatId}:${clerkId}`;
    // RMW with conflict retry — concurrent read acks for the same member
    // (e.g. rapid room open + chat-list tap) race on the doc's `_rev`. The
    // forward-only check re-runs on each retry, so a losing stale attempt
    // no-ops against the winner instead of clobbering it.
    return retryOnConflict(
      `member ${memberId}`,
      async (): Promise<{
        updated: boolean;
        lastReadMessage: string | null;
        lastReadAt: string | null;
      }> => {
        const doc = await members()
          .get(memberId)
          .catch(() => null);
        if (!doc) throw new Error("Chat not found or user not a participant");
        const member = parseDoc(MemberDocSchema, doc, MEMBERS, memberId);
        if (member.lastReadAt && member.lastReadAt >= createdAt) {
          return {
            updated: false,
            lastReadMessage: member.lastReadMessage,
            lastReadAt: member.lastReadAt,
          };
        }
        await members().insert(
          {
            ...asRecord(doc),
            lastReadMessage: messageId,
            lastReadAt: createdAt,
          } as Record<string, unknown>,
          memberId,
        );
        await Promise.all([cache.invalidateChat(chatId), cache.invalidateUnreadUser(chatId, clerkId)]);
        return { updated: true, lastReadMessage: messageId, lastReadAt: createdAt };
      },
    ) as Promise<{
      updated: boolean;
      lastReadMessage: string | null;
      lastReadAt: string | null;
    }>;
  }

  /**
   * userId → lastReadAt for every member of a chat (read receipts are
   * derived from these cursors). Sorted newest-first for stable seenBy
   * ordering.
   */
  async getMemberReadCursors(chatId: string): Promise<Map<string, string>> {
    const membersList = await memberDocs(chatId);
    const cursors = new Map<string, string>();
    for (const m of membersList) {
      if (m.lastReadAt) cursors.set(m.userId, m.lastReadAt);
    }
    return cursors;
  }

  /**
   * Unread count for a member (messages after their last read that they
   * didn't author). Two minimal Mango queries (id-only) on `chat_messages`
   * via the `by-chat-created` index, minus the user's own messages.
   */
  async getUnreadCountForUser(chatId: string, clerkId: string): Promise<number> {
    // Read-through (TTL 30 s); invalidated on read/message writes so the value
    // is never stale past the next write.
    const cached = await cache.getUnreadCached<number>(chatId, clerkId);
    if (cached !== undefined) return cached;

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
    const count = allRes.docs.length - ownRes.docs.length;
    await cache.cacheUnread(chatId, clerkId, count);
    return count;
  }

  /**
   * Unread messages in [chatId] that mention [clerkId] (`@name`) or were
   * sent with `@all`. Mirrors `getUnreadCountForUser`'s cursor semantics
   * (createdAt > lastReadAt, not deleted); own `@all` messages never count.
   * Used for the chat-list "mentioned" badge and mention pushes.
   */
  async getUnreadMentionedCountForUser(chatId: string, clerkId: string): Promise<number> {
    const member = await members()
      .get(`${chatId}:${clerkId}`)
      .catch(() => null);
    if (!member) throw new Error("Chat not found or user not a participant");

    const lastReadAt = asRecord(member).lastReadAt as string | null;
    const msgDb = couch().db.use("chat_messages");
    const selector = {
      chatId,
      isDeleted: false,
      ...(lastReadAt ? { createdAt: { $gt: lastReadAt } } : {}),
    };
    const res = await msgDb.find({
      selector,
      fields: ["mentions", "mentionAll", "authorId"],
      limit: 100000,
      use_index: "by-chat-created",
    });
    return res.docs.filter((d: any) => {
      if (d.authorId === clerkId) return false;
      if (d.mentionAll === true) return true;
      return (d.mentions ?? []).some((m: { userId?: string }) => m.userId === clerkId);
    }).length;
  }

  // ── Route-facing operations (phase 7 cutover) ───────────────────────────

  /** Short label shown in the chat list for media messages without a caption. */
  mediaPreviewLabel(contentType?: string): string {
    return mediaPreviewLabel(contentType);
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
    // No ciphertext metadata: media messages carry none unless they have a
    // caption (show a friendly label); text messages were stored in plaintext
    // (legacy/migrated data), so show the content itself rather than a blank
    // preview.
    if (!d.iv || !d.authTag) {
      return isText ? (d.content ?? "") : this.mediaPreviewLabel(d.contentType);
    }
    const cipher = isText ? (d.content ?? "") : (d.caption ?? "");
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
   * Newest non-event (real conversation) message doc for a chat, or null when
   * the newest few messages are all admin notices. Bounded look-back over the
   * chat's newest messages (by-chat-created index); only called when the chat's
   * lastMessage is itself a system/event message.
   */
  async findLastRealMessageDoc(chatId: string): Promise<Record<string, unknown> | null> {
    const res = await couch()
      .db.use("chat_messages")
      .find({
        selector: { chatId, isDeleted: false },
        sort: [{ createdAt: "desc" }, { _id: "desc" }],
        limit: 5,
        use_index: "by-chat-created",
      });
    for (const d of res.docs) {
      const rec = asRecord(d);
      if (rec.event || rec.contentType === "system") continue;
      return rec;
    }
    return null;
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
      out.push(await this.buildChatSummary(chat, clerkId));
    }
    return out;
  }

  /**
   * `/chats?since=` delta (local-first sync — PLAN-local-first.md C1): full
   * `/chats/all` summaries for the caller's chats whose doc `updatedAt` is
   * strictly after [since], the ids of chats deleted (tombstoned) after
   * [since], and [serverTime] as the next cursor. Membership adds already
   * bump `updatedAt` (addMember); removals bump it via removeMember.
   */
  async getChatSummariesSince(
    clerkId: string,
    since: string,
  ): Promise<{ chats: unknown[]; deletedChatIds: string[]; serverTime: string }> {
    const views = await this.getUserChats(clerkId);
    // ISO timestamps compare correctly as strings; strictly-greater boundary
    // (the client dedupes by _id, so a rare duplicate beats a gap).
    const changed = views
      .filter((c) => c.updatedAt > since)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const summaries: unknown[] = [];
    for (const chat of changed) {
      summaries.push(await this.buildChatSummary(chat, clerkId));
    }

    // Deletion tombstones (`deleted:<chatId>` docs written by deleteChat) via
    // an _all_docs prefix range — no index needed, and normal chat queries
    // never see these docs (no `access` field; direct-id reads only).
    const tRes = await chats().list({
      startkey: "deleted:",
      endkey: "deleted:\ufff0",
      include_docs: true,
    });
    const deletedChatIds = tRes.rows
      .map((r) => ({ id: r.id, doc: r.doc as { deletedAt?: string } | null }))
      .filter(({ doc }) => typeof doc?.deletedAt === "string" && doc.deletedAt > since)
      .map(({ id }) => id.slice("deleted:".length));

    return { chats: summaries, deletedChatIds, serverTime: new Date().toISOString() };
  }

  /** One `/chats/all` row (shared by getChatSummaries + getChatSummariesSince). */
  private async buildChatSummary(chat: ChatView, clerkId: string): Promise<Record<string, unknown>> {
    const self = chat.participants.find((p) => p.user.userId === clerkId);
    const base: Record<string, unknown> = {
      _id: chat._id,
      name: chat.name || null,
      access: chat.access,
      unreadCount: await this.getUnreadCountForUser(chat._id, clerkId),
      mentionedCount: await this.getUnreadMentionedCountForUser(chat._id, clerkId),
      updatedAt: chat.updatedAt,
      lastMessage: null,
      mutedByUser: isSelfMutedNow(self?.selfMutedUntil),
      selfMutedUntil: self?.selfMutedUntil ?? null,
    };

    if (chat.lastMessage) {
      const msgDoc = await couch()
        .db.use("chat_messages")
        .get(chat.lastMessage)
        .catch(() => null);
      if (msgDoc) {
        // Admin notices ("X updated the room", invites, kicks, role changes)
        // are stored as system/event messages and bump chat.lastMessage;
        // using one as the list preview would clobber the last real message
        // the moment a room is updated. Walk back to the newest real message.
        let m = asRecord(msgDoc);
        if ((m.event as string | undefined) || m.contentType === "system") {
          const real = await this.findLastRealMessageDoc(chat._id);
          if (real) m = real;
        }
        const author = await usersStore.getUserPublicProfile((m.authorId as string) ?? "");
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
              ? ((m.content as string) ?? null)
              : null,
          sentAt: (m.createdAt as string) ?? null,
          senderId: author?.username ?? "",
        };
      }
    }

    if (chat.access !== "direct") {
      return {
        ...base,
        pictureUrl: chat.pictureUrl || null,
        description: chat.description || "",
        participantCount: chat.participants.length,
        previewMembers: chat.participants.slice(0, 3).map((p) => p.user.username || "User"),
      };
    }
    const other = chat.participants.find((p) => p.user.userId !== clerkId);
    return {
      ...base,
      otherUser: other
        ? {
            clerkId: other.user.userId,
            name: other.user.username || "User",
            imageUrl: other.user.profileImageUrl || null,
          }
        : null,
    };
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
        entry.isRequested = !!reqDoc && asRecord(reqDoc).status === "pending";
      }
      out.push(entry);
      if (out.length >= 10) break;
    }
    return out;
  }

  /** Adds a member to a chat (join / invite / auto-join). */
  async addMember(chatId: string, clerkId: string, role: MemberRole = "member"): Promise<void> {
    const memberId = `${chatId}:${clerkId}`;
    const now = new Date().toISOString();
    // Get-or-create is racy too: two concurrent joins both see "missing",
    // the second bare insert hits a 409 — retry re-reads and patches.
    await retryOnConflict(`member ${memberId}`, async () => {
      const existing = await members()
        .get(memberId)
        .catch(() => null);
      const base = {
        chatId,
        userId: clerkId,
        role,
        mutedUntil: null,
        lastReadMessage: null,
        lastReadAt: null,
        joinedAt: existing ? ((asRecord(existing).joinedAt as string) ?? now) : now,
      };
      if (existing) {
        await members().insert(
          { ...asRecord(existing), ...base } as Record<string, unknown>,
          memberId,
        );
      } else {
        await members().insert(base as Record<string, unknown>, memberId);
      }
    });
    await cache.invalidateChat(chatId);
  }

  /** Removes a member from a chat (leave / kick). */
  async removeMember(chatId: string, clerkId: string): Promise<void> {
    const memberId = `${chatId}:${clerkId}`;
    const doc = await members()
      .get(memberId)
      .catch(() => null);
    if (!doc) return;
    await members().destroy(memberId, (doc as { _rev: string })._rev);
    // Bump updatedAt so `/chats?since=` deltas notice membership changes
    // (local-first sync — PLAN-local-first.md C1). Best-effort: the chat may
    // be mid-teardown and gone already.
    await this.patchChat(chatId, { updatedAt: new Date().toISOString() }).catch(() => {});
    await cache.invalidateChat(chatId);
  }

  /** Updates a member's role (owner transfer on leave). */
  async setMemberRole(chatId: string, clerkId: string, role: MemberRole): Promise<void> {
    const memberId = `${chatId}:${clerkId}`;
    await retryOnConflict(`member ${memberId}`, async () => {
      const doc = await members()
        .get(memberId)
        .catch(() => null);
      if (!doc) throw new Error("Member not found");
      await members().insert({ ...asRecord(doc), role } as Record<string, unknown>, memberId);
    });
    await cache.invalidateChat(chatId);
  }

  /** RMW on a chat doc: read → patch → PUT with _rev, retrying on conflict. */
  async patchChat(chatId: string, patch: Record<string, unknown>): Promise<ChatView> {
    return retryOnConflict(`chat ${chatId}`, async () => {
      const doc = await chats()
        .get(chatId)
        .catch(() => null);
      if (!doc) throw new Error("Chat not found");
      const merged = {
        ...asRecord(doc),
        ...patch,
      } as Record<string, unknown>;
      await chats().insert(merged, chatId);
      // Invalidate before re-reading so toChatView rebuilds the fresh view.
      await cache.invalidateChat(chatId);
      return (await this.toChatView(chatId))!;
    }) as Promise<ChatView>;
  }

  /** Renames a chat (admin only). Returns the updated view. */
  async renameChat(chatId: string, name: string): Promise<ChatView> {
    return this.patchChat(chatId, {
      name,
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * Sets (or clears) an admin-imposed mute on a member. `mutedUntil: null`
   * clears the mute. Invalidates the ChatView so every send gate
   * (`sendMessageDeniedReason`'s `mutedUntil` check) sees it immediately.
   * Returns the new `mutedUntil`.
   */
  async setMemberMuted(
    chatId: string,
    clerkUserId: string,
    mutedUntil: string | null,
  ): Promise<string | null> {
    const memberId = `${chatId}:${clerkUserId}`;
    await retryOnConflict(`member ${memberId}`, async () => {
      const doc = await members()
        .get(memberId)
        .catch(() => null);
      if (!doc) throw new Error("Member not found");
      await members().insert(
        {
          ...asRecord(doc),
          mutedUntil,
        } as Record<string, unknown>,
        memberId,
      );
    });
    await cache.invalidateChat(chatId);
    return mutedUntil;
  }

  /**
   * Sets the per-user self-mute expiry (`selfMutedUntil`) on a member doc.
   * Null clears the mute. Invalidates the ChatView cache.
   */
  async setSelfMuted(
    chatId: string,
    clerkUserId: string,
    selfMutedUntil: string | null,
  ): Promise<string | null> {
    const memberId = `${chatId}:${clerkUserId}`;
    await retryOnConflict(`member ${memberId}`, async () => {
      const doc = await members()
        .get(memberId)
        .catch(() => null);
      if (!doc) throw new Error("Member not found");
      await members().insert(
        {
          ...asRecord(doc),
          selfMutedUntil,
        } as Record<string, unknown>,
        memberId,
      );
    });
    await cache.invalidateChat(chatId);
    return selfMutedUntil;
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

  /** Sets (or clears, when [code] is null) the room's invite code. */
  async setInviteCode(chatId: string, code: string | null): Promise<ChatView> {
    return this.patchChat(chatId, {
      inviteCode: code,
      updatedAt: new Date().toISOString(),
    });
  }

  /** Finds the chat holding [code] via the `by-invite-code` index, or null. */
  async getChatByInviteCode(code: string): Promise<ChatView | null> {
    const res = await chats().find({
      selector: { inviteCode: code },
      fields: ["_id"],
      limit: 1,
      use_index: "by-invite-code",
    });
    if (res.docs.length === 0) return null;
    return this.toChatView(res.docs[0]!._id);
  }

  /** Updates the send policy (admin only). */
  async updateChatSendPolicy(chatId: string, canSendMessages: ChatSendPolicy): Promise<ChatView> {
    return this.patchChat(chatId, {
      canSendMessages,
      updatedAt: new Date().toISOString(),
    });
  }

  /** Sets the room picture URL (admin only; empty string clears it). */
  async updateChatPicture(chatId: string, pictureUrl: string): Promise<ChatView> {
    return this.patchChat(chatId, {
      pictureUrl: pictureUrl || null,
      updatedAt: new Date().toISOString(),
    });
  }

  /** Sets the room description (admin only; empty string clears it). */
  async updateChatDescription(chatId: string, description: string): Promise<ChatView> {
    return this.patchChat(chatId, {
      description,
      updatedAt: new Date().toISOString(),
    });
  }

  /** Deletes a chat (empty-room cleanup on leave). */
  async deleteChat(chatId: string): Promise<void> {
    // Best-effort: remove this chat's media assets from Cloudinary before the
    // messages go. Never fails the teardown — leftovers are caught by the
    // orphan-cleanup script.
    const msgDb = couch().db.use("chat_messages");
    try {
      const media = await msgDb.find({
        selector: { chatId, cloudinaryPublicId: { $exists: true } },
        fields: ["_id", "cloudinaryPublicId", "contentType"],
      });
      const assets = (
        media.docs as unknown as Array<{
          cloudinaryPublicId?: string;
          contentType?: string;
        }>
      )
        .map((d) => ({
          publicId: d.cloudinaryPublicId as string,
          contentType: d.contentType as string,
        }))
        .filter((a) => typeof a.publicId === "string");
      if (assets.length > 0) {
        const { ok, failed } = await deleteCloudinaryResources(assets);
        if (failed > 0) {
          console.warn(
            `[chats] deleted ${ok}/${assets.length} Cloudinary assets for chat ${chatId} (${failed} failed)`,
          );
        }
      }
    } catch (err) {
      console.warn(`[chats] Cloudinary cleanup for chat ${chatId} failed:`, err);
    }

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
    // Deletion tombstone for `/chats?since=` deltas (PLAN-local-first.md C1).
    // Idempotent across repeated teardowns (smoke scripts): a conflict just
    // means the tombstone already exists. Written before the chat doc goes
    // away; normal chat reads never match it (direct-id lookups only).
    await chats()
      .insert(
        { kind: "chat-tombstone", chatId, deletedAt: new Date().toISOString() } as Record<
          string,
          unknown
        >,
        `deleted:${chatId}`,
      )
      .catch(() => {});

    const chatDoc = await chats()
      .get(chatId)
      .catch(() => null);
    if (chatDoc) {
      await chats().destroy(chatId, (chatDoc as { _rev: string })._rev);
    }
    await cache.invalidateChat(chatId);
  }

  /** Number of chats both users share (for user profiles). */
  async getSharedRoomCount(a: string, b: string): Promise<number> {
    const [aRes, bRes] = await Promise.all([
      members().find({ selector: { userId: a }, fields: ["chatId"], use_index: "by-userId" }),
      members().find({ selector: { userId: b }, fields: ["chatId"], use_index: "by-userId" }),
    ]);
    const aIds = new Set(
      aRes.docs
        .map((d) => asRecord(d).chatId as string | undefined)
        .filter((c): c is string => typeof c === "string"),
    );
    const bIds = new Set(
      bRes.docs
        .map((d) => asRecord(d).chatId as string | undefined)
        .filter((c): c is string => typeof c === "string"),
    );
    let count = 0;
    for (const id of aIds) if (bIds.has(id)) count++;
    return count;
  }
}

export const chatsStore = new ChatsStore();
