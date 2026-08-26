// CouchDB-backed message store (migration from Firestore — see tasks.md).
// Replaces the Firestore implementation in place with the same exported
// functions/types, so routes, services and smoke scripts are unchanged.
//
// Design:
//  - `chat_messages/{messageId}` — one doc per message (`crypto.randomUUID()`
//    id), keyed by chatId + authorId (Clerk ID), createdAt as ISO string.
//  - Keyset cursor pagination on `["chatId","isDeleted","createdAt","_id"]`
//    via the `by-chat-created` Mango index. `before` is an opaque value (a
//    message id, or an ISO date for backward compatibility); older pages use
//    a compound `$or` (createdAt < cursor OR same createdAt AND _id < cursor)
//    so pages stay deterministic when messages share a timestamp.
//  - Encryption round-trip is identical to the old Mongo service:
//    content/caption are AES ciphertext on disk, decrypted only on read.
//  - Output shape mirrors the populated Mongoose message JSON, so the client
//    contract is unchanged.

import { randomUUID } from "node:crypto";
import { couch } from "./couch.js";
import * as cache from "./cache.js";
import { asRecord, isConflict, retryOnConflict } from "./db-util.js";
import type { MessageDoc } from "./schema.js";
import { ChatDocSchema, MessageDocSchema, isNotFound, parseDoc } from "./schema.js";
import { usersStore } from "./users.store.js";
import { chatsStore } from "./chats.store.js";
import { decryptMessage, encryptMessage } from "../utils/encryptHelper.js";
import { deleteFromCloudinary } from "../services/cloudinary.service.js";

export type MessageContentType = "text" | "image" | "file" | "video" | "audio" | "system";
export type MessageEvent =
  | "join"
  | "leave"
  | "kick"
  | "invite"
  | "room-update"
  | "friend-removed"
  | "mute"
  | "unmute";

/** A message as returned to clients (mirrors the populated Mongo JSON). */
export interface MessageView {
  _id: string;
  content: string; // decrypted for text/system; URL for media
  // iv/authTag intentionally absent — the old schema's toJSON strips them.
  encryptionVersion: number;
  author: {
    _id: string;
    userId: string;
    username: string;
    profileImageUrl: string;
  };
  chat: string;
  createdAt: string;
  isEdited: boolean;
  editedAt: string | null;
  isDeleted: boolean;
  deletedAt: string | null;
  contentType: MessageContentType;
  event?: MessageEvent;
  /** Populated reply (mirrors the old `.populate("replyTo")` output). */
  replyTo: {
    _id: string;
    content: string;
    author: MessageView["author"];
    createdAt: string;
  } | null;
  fileName: string;
  mimeType: string;
  fileSize: number;
  cloudinaryPublicId: string | null;
  caption: string | null; // decrypted
  /** Forward provenance — a copy of a message from another chat. */
  forwardedFrom: {
    chatId: string;
    messageId: string;
    authorId: string;
    username: string;
  } | null;
  /** Readers who have seen this message — derived from member read cursors
   * (`lastReadAt >= createdAt`). Only populated on the author's own
   * messages (and only when the requester is the author); empty otherwise.
   * [lastReadAt] is the reader's cursor timestamp (when they read it). */
  seenBy: { userId: string; username: string; lastReadAt: string }[];
  /** Resolved @mentions (server-side on send); `mentionAll` for `@all`. */
  mentions: { userId: string; username: string }[];
  mentionAll: boolean;
}

const MESSAGES = "chat_messages";
const messages = () => couch().db.use(MESSAGES);

const iso = (d: string | null) => d || null;

/** Decrypts a message's content (text/system) or caption (media) for the
 * view, exactly like the old Mongo service's read path. */
function decryptForView(doc: MessageDoc): {
  content: string;
  caption: string | null;
} {
  if (doc.contentType === "text" || doc.contentType === "system") {
    // No ciphertext metadata → the message was stored in plaintext
    // (legacy/migrated data); show it as-is instead of failing decryption.
    if (!doc.iv || !doc.authTag) {
      return { content: doc.content, caption: null };
    }
    try {
      return {
        content: decryptMessage({
          content: doc.content,
          iv: doc.iv,
          authTag: doc.authTag,
        }),
        caption: null,
      };
    } catch {
      return { content: "[Unable to decrypt message]", caption: null };
    }
  }
  let caption: string | null = null;
  if (doc.caption) {
    try {
      caption = decryptMessage({
        content: doc.caption,
        iv: doc.iv ?? "",
        authTag: doc.authTag ?? "",
      });
    } catch {
      caption = "[Unable to decrypt caption]";
    }
  }
  return { content: doc.content, caption };
}

function messageFromDoc(raw: unknown): MessageDoc {
  return parseDoc(MessageDocSchema, raw, MESSAGES, (raw as { _id?: string } | null)?._id ?? "?");
}

async function authorView(clerkId: string): Promise<MessageView["author"]> {
  const user = await usersStore.getUserPublicProfile(clerkId);
  return {
    _id: clerkId,
    userId: clerkId,
    username: user?.username ?? "",
    profileImageUrl: user?.profileImageUrl ?? "",
  };
}

async function messageDocById(messageId: string): Promise<MessageDoc | null> {
  const doc = await messages()
    .get(messageId)
    .catch(() => null);
  if (!doc) return null;
  return messageFromDoc(doc);
}

async function toMessageView(
  id: string,
  doc: MessageDoc,
  seenBy: MessageView["seenBy"] = [],
): Promise<MessageView> {
  const { content, caption } = decryptForView(doc);
  const author = await authorView(doc.authorId);

  // Populate replyTo (content + author + createdAt), mirroring the old
  // `.populate("replyTo")` output.
  let replyTo: MessageView["replyTo"] = null;
  if (doc.replyTo) {
    const rDoc = await messageDocById(doc.replyTo);
    if (rDoc) {
      const rText = decryptForView(rDoc);
      replyTo = {
        _id: doc.replyTo,
        content: rText.content,
        author: await authorView(rDoc.authorId),
        createdAt: rDoc.createdAt,
      };
    }
  }

  return {
    _id: id,
    content,
    encryptionVersion: doc.encryptionVersion,
    author,
    chat: doc.chatId,
    createdAt: doc.createdAt,
    isEdited: doc.isEdited,
    editedAt: iso(doc.editedAt),
    isDeleted: doc.isDeleted,
    deletedAt: iso(doc.deletedAt),
    contentType: doc.contentType,
    ...(doc.event ? { event: doc.event } : {}),
    replyTo,
    fileName: doc.fileName,
    mimeType: doc.mimeType,
    fileSize: doc.fileSize,
    cloudinaryPublicId: doc.cloudinaryPublicId,
    caption,
    forwardedFrom: doc.forwardedFrom ?? null,
    seenBy,
    mentions: doc.mentions ?? [],
    mentionAll: doc.mentionAll ?? false,
  };
}

async function messageViewById(messageId: string): Promise<MessageView | null> {
  const doc = await messageDocById(messageId);
  if (!doc) return null;
  return toMessageView(messageId, doc);
}

/** Thrown by `getMessagesAfter` when the `after` cursor is neither a known
 * message id nor an ISO timestamp. Routes map it to HTTP 400 — unlike the
 * tolerant backward `before` cursor, a broken delta cursor must be loud or
 * clients would silently miss messages. */
export class InvalidDeltaCursorError extends Error {}

/**
 * Shared page decoration for both pagination directions: applies
 * "delete for me" hiding, then resolves author read receipts (`seenBy`) from
 * member read cursors. Input order is preserved — callers sort/reverse as
 * their direction requires.
 */
async function buildPageViews(
  chatId: string,
  page: { id: string; doc: MessageDoc }[],
  forUserId?: string,
): Promise<MessageView[]> {
  // "Delete for me": hide messages this user opted out of (post-filter;
  // pagination cursors stay based on the unfiltered page).
  const visible =
    forUserId == null
      ? page
      : page.filter(({ doc }) => !(doc.deletedFor ?? []).includes(forUserId));

  // Read receipts: the author sees who has read each of their messages,
  // derived from member read cursors (`lastReadAt >= createdAt`) — no
  // per-message writes. Only the author's own messages carry `seenBy`;
  // other members never receive it. Usernames are bulk-resolved once per
  // page.
  // userId + cursor pairs first; usernames are resolved in bulk below.
  const seenByIds = new Map<string, { userId: string; lastReadAt: string }[]>();
  if (forUserId != null) {
    const cursors = await chatsStore.getMemberReadCursors(chatId);
    if (cursors.size > 0) {
      const readerIds = new Set<string>();
      for (const { id, doc } of visible) {
        if (doc.authorId !== forUserId) continue;
        const readers = [...cursors.entries()]
          .filter(([userId, lastReadAt]) => userId !== forUserId && lastReadAt >= doc.createdAt)
          .sort((a, b) => a[1].localeCompare(b[1]));
        if (readers.length === 0) continue;
        seenByIds.set(
          id,
          readers.map(([userId, lastReadAt]) => ({ userId, lastReadAt })),
        );
        for (const [userId] of readers) readerIds.add(userId);
      }
    }
  }
  const seenByMap = new Map<string, MessageView["seenBy"]>();
  if (forUserId != null && seenByIds.size > 0) {
    const readerIds = new Set<string>();
    for (const readers of seenByIds.values()) {
      for (const r of readers) readerIds.add(r.userId);
    }
    const users = await usersStore.getUserPublicProfiles([...readerIds]);
    const byId = new Map(users.map((u) => [u.userId, u.username]));
    for (const [messageId, readers] of seenByIds) {
      seenByMap.set(
        messageId,
        readers.map((r) => ({
          userId: r.userId,
          username: byId.get(r.userId) ?? "",
          lastReadAt: r.lastReadAt,
        })),
      );
    }
  }

  return Promise.all(
    visible.map((d) => toMessageView(d.id, d.doc, seenByMap.get(d.id) ?? [])),
  );
}

/**
 * Fetches a page of messages newest-first with a "before" cursor, returning
 * them in chronological order (mirrors MessageService.getMessages).
 *
 * Keyset pagination on (createdAt, _id) via Mango: the first page is a plain
 * DESC fetch; older pages add a compound `$or` bound (createdAt < cursor OR
 * createdAt == cursor AND _id < cursor) so pages stay deterministic when
 * messages share a timestamp. `before` is the opaque cursor the client
 * round-trips (a message id, or an ISO date for backward compatibility).
 */
export interface CreateMessageInput {
  chatId: string;
  clerkUserId: string;
  content: string;
  contentType?: MessageContentType;
  event?: MessageEvent;
  replyToMessageId?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
  cloudinaryPublicId?: string | null;
  fileName?: string | null;
  caption?: string | null;
  /**
   * Whether the chat's lastMessage should point at this message. False for
   * admin notices ("X updated the room", invites, kicks, role changes) so
   * they never clobber the last real conversation message. Defaults to true.
   */
  bumpLastMessage?: boolean;
  /** Resolved @mentions (server-side); `mentionAll` when `@all` present. */
  mentions?: { userId: string; username: string }[];
  mentionAll?: boolean;
  /** Forward provenance — set when this message is a copy from another chat. */
  forwardedFrom?: {
    chatId: string;
    messageId: string;
    authorId: string;
    username: string;
  } | null;
}

export class MessagesStore {
  /**
   * Single message view (used by the WS `read` handler to resolve a message
   * id → createdAt). No `seenBy` (no requester context) — the read handler
   * only needs the timestamp and chat id.
   */
  async getMessageById(messageId: string): Promise<MessageView | null> {
    return messageViewById(messageId);
  }

  async getMessages(
    chatId: string,
    limit = 50,
    before?: string,
    forUserId?: string,
  ): Promise<{
    messages: MessageView[];
    hasMore: boolean;
    nextCursor: string | null;
  }> {
    const baseSelector = {
      chatId,
      isDeleted: false,
    };

    let docs: { id: string; doc: MessageDoc }[];

    if (!before) {
      // First page: plain DESC fetch (limit+1 for hasMore).
      const res = await messages().find({
        selector: baseSelector,
        sort: [{ createdAt: "desc" }, { _id: "desc" }],
        limit: limit + 1,
        use_index: "by-chat-created",
      });
      docs = res.docs.map((d) => ({ id: d._id, doc: messageFromDoc(d) }));
    } else {
      const cursorDoc = await messageDocById(before);
      if (!cursorDoc && Number.isNaN(Date.parse(before))) {
        // Unknown cursor (e.g. the message was hard-deleted since, or the
        // client sent a synthetic id). Fall back to the newest page rather
        // than 500 — the client dedupes overlapping messages by id.
        const res = await messages().find({
          selector: baseSelector,
          sort: [{ createdAt: "desc" }, { _id: "desc" }],
          limit: limit + 1,
          use_index: "by-chat-created",
        });
        docs = res.docs.map((d) => ({ id: d._id, doc: messageFromDoc(d) }));
      } else if (cursorDoc) {
        // Keyset bound: everything strictly older than (cursor.createdAt, before).
        const res = await messages().find({
          selector: {
            ...baseSelector,
            $or: [
              { createdAt: { $lt: cursorDoc.createdAt } },
              { createdAt: cursorDoc.createdAt, _id: { $lt: before } },
            ],
          },
          sort: [{ createdAt: "desc" }, { _id: "desc" }],
          limit: limit + 1,
          use_index: "by-chat-created",
        });
        docs = res.docs.map((d) => ({ id: d._id, doc: messageFromDoc(d) }));
      } else {
        // `before` is an ISO date (backward compatibility): bound on createdAt.
        const res = await messages().find({
          selector: {
            ...baseSelector,
            createdAt: { $lt: new Date(Date.parse(before)).toISOString() },
          },
          sort: [{ createdAt: "desc" }, { _id: "desc" }],
          limit: limit + 1,
          use_index: "by-chat-created",
        });
        docs = res.docs.map((d) => ({ id: d._id, doc: messageFromDoc(d) }));
      }
    }

    const hasMore = docs.length === limit + 1;
    const page = hasMore ? docs.slice(0, limit) : docs;
    const views = await buildPageViews(chatId, page, forUserId);

    // Mango returns newest-first; the client wants chronological order. The
    // next-older-page cursor is the oldest message of the SHOWN page (last in
    // the DESC result, excluding the hasMore sentinel), so no message is
    // skipped between pages.
    const oldestShown = page.length > 0 ? page[page.length - 1]!.id : null;
    return {
      messages: views.reverse(),
      hasMore,
      nextCursor: hasMore ? oldestShown : null,
    };
  }

  /**
   * Delta catch-up for local-first sync (PLAN-local-first.md C1): the mirror
   * of `getMessages` — messages strictly NEWER than the `after` cursor, in
   * chronological (ascending) order, bounded by [limit]. The cursor is a
   * message id (deterministic `(createdAt, _id)` tie-break) or an ISO
   * timestamp. Unresolvable cursors throw `InvalidDeltaCursorError` (→ HTTP
   * 400) rather than silently falling back: delta clients dedupe by id, so a
   * loud error is always safer than a hidden gap.
   *
   * Returns `nextAfter` = the id of the newest SHOWN message for the client
   * to round-trip as the next cursor (null once caught up).
   */
  async getMessagesAfter(
    chatId: string,
    limit = 50,
    after: string,
    forUserId?: string,
  ): Promise<{
    messages: MessageView[];
    hasMore: boolean;
    nextAfter: string | null;
  }> {
    const baseSelector = {
      chatId,
      isDeleted: false,
    };

    // Resolve the cursor: a real message id wins; otherwise it must be ISO.
    const cursorDoc = await messageDocById(after);
    if (!cursorDoc && Number.isNaN(Date.parse(after))) {
      throw new InvalidDeltaCursorError(
        "after must be a message id or an ISO timestamp",
      );
    }

    const res = await messages().find({
      selector: cursorDoc
        ? {
            ...baseSelector,
            $or: [
              { createdAt: { $gt: cursorDoc.createdAt } },
              { createdAt: cursorDoc.createdAt, _id: { $gt: after } },
            ],
          }
        : {
            ...baseSelector,
            createdAt: { $gt: new Date(Date.parse(after)).toISOString() },
          },
      sort: [{ createdAt: "asc" }, { _id: "asc" }],
      limit: limit + 1,
      use_index: "by-chat-created",
    });
    const docs = res.docs.map((d) => ({ id: d._id, doc: messageFromDoc(d) }));

    const hasMore = docs.length === limit + 1;
    const page = hasMore ? docs.slice(0, limit) : docs;
    const views = await buildPageViews(chatId, page, forUserId);

    // Already ascending. The continuation cursor is the newest SHOWN message
    // (last in the ASC result, excluding the hasMore sentinel), so nothing is
    // skipped between delta pages.
    const newestShown = page.length > 0 ? page[page.length - 1]!.id : null;
    return {
      messages: views,
      hasMore,
      nextAfter: hasMore ? newestShown : null,
    };
  }

  /**
   * Hides a message from one user's own history ("delete for me"). Idempotent,
   * never broadcasts, and leaves the chat's lastMessage alone — other
   * participants are unaffected. Any participant may hide any message.
   */
  async markDeletedForUser({
    messageId,
    clerkUserId,
  }: {
    messageId: string;
    clerkUserId: string;
  }): Promise<{ success: boolean; messageId: string }> {
    const doc = await messageDocById(messageId);
    if (!doc) throw new Error("Message not found");
    const chat = await chatsStore.getChatById(doc.chatId);
    if (!chat || !chatsStore.isUserInChat(chat, clerkUserId)) {
      throw new Error("Chat not found or user not authorized");
    }
    // RMW: append to deletedFor (arrayUnion equivalent), retry on conflict.
    await this.rmwMessage(messageId, (d) => {
      const deletedFor = new Set([...(d.deletedFor ?? []), clerkUserId]);
      return { deletedFor: [...deletedFor] };
    });
    return { success: true, messageId };
  }

  /** All media messages in a chat, newest first (decrypted captions). */
  async getMediaMessages(chatId: string): Promise<MessageView[]> {
    // Mango can't sort by createdAt when contentType uses `$in` (a range field
    // between equality and sort), so fetch by chatId (newest first) via the
    // `by-chat-time` index and filter media types client-side.
    const res = await messages().find({
      selector: { chatId },
      sort: [{ createdAt: "desc" }],
      limit: 500,
      use_index: "by-chat-time",
    });
    const media = res.docs
      .map((d) => ({ id: d._id, doc: messageFromDoc(d) }))
      .filter(({ doc }) => ["image", "file", "video"].includes(doc.contentType))
      .slice(0, 200);
    const views = await Promise.all(media.map((m) => toMessageView(m.id, m.doc)));
    return views.reverse();
  }

  /**
   * Forwards a message from the source chat into [targetChatId] as a NEW
   * message authored by [clerkUserId]. Copies the decrypted text (re-encrypted
   * on write) or the media metadata (Cloudinary URL + public id, no
   * re-upload), tags it `forwardedFrom` for the "Forwarded from …" label, and
   * bumps the target chat's lastMessage like any other send. Enforces source +
   * target membership and the target chat's send policy.
   */
  async forwardMessage({
    messageId,
    sourceChatId,
    targetChatId,
    clerkUserId,
  }: {
    messageId: string;
    sourceChatId: string;
    targetChatId: string;
    clerkUserId: string;
  }): Promise<MessageView> {
    const author = await usersStore.getOrCreateUserByClerkId(clerkUserId);
    const [sourceChat, targetChat] = await Promise.all([
      chatsStore.getChatById(sourceChatId),
      chatsStore.getChatById(targetChatId),
    ]);
    if (!sourceChat) throw new Error("Source chat not found");
    if (!targetChat) throw new Error("Target chat not found");
    if (!chatsStore.isUserInChat(sourceChat, author.userId)) {
      throw new Error("You are not a member of the source chat");
    }
    if (!chatsStore.isUserInChat(targetChat, author.userId)) {
      throw new Error("You are not a member of the target chat");
    }
    // Live gate (not the static policy check): for direct targets this also
    // requires the pair to still be friends and unblocked, so a legacy
    // unlocked DM can't become an ex-friend/block-evasion write path.
    const denied = await chatsStore.sendMessageDeniedReasonLive(targetChatId, author.userId);
    if (denied) throw new Error(denied);

    const doc = await messageDocById(messageId);
    if (!doc || doc.chatId !== sourceChatId) {
      throw new Error("Message not found in the source chat");
    }
    const contentType: MessageContentType = doc.contentType;
    if (doc.isDeleted || doc.event) {
      throw new Error("This message cannot be forwarded");
    }
    const isText = contentType === "text" || contentType === "system";
    if (!isText && !["image", "file", "video", "audio"].includes(contentType)) {
      throw new Error("This message cannot be forwarded");
    }

    const { content, caption } = decryptForView(doc);
    const sourceAuthor = await usersStore.getUserPublicProfile(doc.authorId);

    const input: CreateMessageInput = isText
      ? { chatId: targetChatId, clerkUserId, content, contentType: "text" }
      : {
            chatId: targetChatId,
            clerkUserId,
            content,
            contentType,
            mimeType: doc.mimeType,
            fileSize: doc.fileSize,
            cloudinaryPublicId: doc.cloudinaryPublicId,
            fileName: doc.fileName,
            caption,
          };
    // Tag forwardedFrom for cross-chat forwards and forwards of other
    // people's messages. Only skip when forwarding your own message
    // within the same chat (looks like a regular send).
    if (doc.authorId !== clerkUserId || doc.chatId !== targetChatId) {
      input.forwardedFrom = {
        chatId: doc.chatId,
        messageId: doc._id,
        authorId: doc.authorId,
        username: sourceAuthor?.username ?? "",
      };
    }
    return this.createMessage(input);
  }

  /**
   * Creates a message: verifies membership + send permission, encrypts text /
   * system content (or the caption for media), writes the message and bumps
   * the chat's lastMessage (two writes; the soft-delete path repairs
   * lastMessage if the bump fails).
   */
  async createMessage(input: CreateMessageInput): Promise<MessageView> {
    const {
      chatId,
      clerkUserId,
      content,
      contentType = "text",
      event,
      replyToMessageId,
      mimeType,
      fileSize,
      cloudinaryPublicId,
      fileName,
      caption,
      bumpLastMessage = true,
      mentions,
      mentionAll,
      forwardedFrom,
    } = input;

    if (!content?.trim()) throw new Error("Message content cannot be empty");

    const author = await usersStore.getOrCreateUserByClerkId(clerkUserId);
    const chat = await chatsStore.getChatById(chatId);
    if (!chat) throw new Error("Chat not found or user not authorized");
    if (!chatsStore.isUserInChat(chat, author.userId)) {
      throw new Error("Chat not found or user not authorized");
    }
    if (!chatsStore.canSendMessage(chat, author.userId)) {
      throw new Error("You do not have permission to send messages in this chat");
    }

    const now = new Date().toISOString();
    const common = {
      chatId,
      authorId: author.userId,
      replyTo: replyToMessageId || null,
      isEdited: false,
      editedAt: null,
      isDeleted: false,
      deletedAt: null,
      deletedFor: [],
      createdAt: now,
      mentions: mentions ?? [],
      mentionAll: mentionAll ?? false,
      forwardedFrom: forwardedFrom ?? null,
    };
    let stored: Record<string, unknown>;
    if (contentType === "text" || contentType === "system") {
      const enc = encryptMessage(content.trim());
      stored = {
        ...common,
        content: enc.content,
        iv: enc.iv,
        authTag: enc.authTag,
        encryptionVersion: 1,
        contentType,
        ...(event ? { event } : {}),
        fileName: "",
        mimeType: "",
        fileSize: 0,
        cloudinaryPublicId: null,
        caption: null,
      };
    } else {
      if (!mimeType) throw new Error("mimeType is required for non-text messages");
      if (!content) throw new Error("url is required for non-text messages");
      if (!fileSize) throw new Error("fileSize is required for non-text messages");
      if (!cloudinaryPublicId)
        throw new Error("cloudinaryPublicId is required for non-text messages");
      if (!fileName) throw new Error("filename is required for non-text messages");
      const captionEnc = caption ? encryptMessage(caption.trim()) : null;
      stored = {
        ...common,
        content: content.trim(),
        contentType,
        encryptionVersion: 1,
        fileName,
        mimeType,
        fileSize,
        cloudinaryPublicId,
        caption: captionEnc?.content ?? null,
        ...(captionEnc ? { iv: captionEnc.iv, authTag: captionEnc.authTag } : {}),
      };
    }

    const messageId = randomUUID();
    await messages().insert(stored as Record<string, unknown>, messageId);

    // Bump the chat's lastMessage (two-step write; failure is non-fatal — the
    // soft-delete path repairs lastMessage, and the list refreshes on read).
    // Admin notices opt out so a room update never changes the last message.
    if (bumpLastMessage) {
      await this.bumpChatLastMessage(chatId, messageId, now);
    }
    // Busts the ChatView (lastMessage changed) + all unread counts (admin
    // notices included — they're counted by getUnreadCountForUser).
    await cache.invalidateChat(chatId);
    return (await messageViewById(messageId))!;
  }

  /** Updates chat.lastMessage / lastMessageAt / updatedAt (RMW, best-effort). */
  async bumpChatLastMessage(chatId: string, messageId: string, createdAt: string): Promise<void> {
    const chatsDb = couch().db.use("chat_chats");
    await retryOnConflict(
      `chat ${chatId} lastMessage bump`,
      async () => {
        const chatDoc = await chatsDb
          .get(chatId)
          .catch((e) => (isNotFound(e) ? null : Promise.reject(e)));
        if (!chatDoc) return; // chat gone — nothing to bump
        const merged = {
          ...parseDoc(ChatDocSchema, chatDoc, "chat_chats", chatId),
          lastMessage: messageId,
          lastMessageAt: createdAt,
          updatedAt: createdAt,
        };
        try {
          await chatsDb.insert(merged as Record<string, unknown>, chatId);
          // chat.lastMessage/lastMessageAt/updatedAt changed → stale ChatView.
          await cache.invalidateChat(chatId);
        } catch (err) {
          if (!isConflict(err)) return; // non-conflict failure → skip bump
          throw err; // conflict → retry
        }
      },
      // The two-step write is non-fatal — the soft-delete path repairs
      // lastMessage, and the list refreshes on read.
      true,
    );
  }

  /** Read-modify-write on a message doc with conflict retry. */
  async rmwMessage(
    messageId: string,
    mutate: (doc: MessageDoc) => Record<string, unknown>,
  ): Promise<MessageDoc> {
    return retryOnConflict(`message ${messageId}`, async () => {
      const doc = await messageDocById(messageId);
      if (!doc) throw new Error("Message not found");
      const merged = {
        ...asRecord(await messages().get(messageId)),
        ...mutate(doc),
      };
      await messages().insert(merged as Record<string, unknown>, messageId);
      return messageFromDoc(merged);
    }) as Promise<MessageDoc>;
  }

  /** Re-encrypts a message's content (text) or caption (media). Author only. */
  async editMessage({
    messageId,
    newContent,
    clerkUserId,
    mentions,
    mentionAll,
  }: {
    messageId: string;
    newContent: string;
    clerkUserId: string;
    mentions?: { userId: string; username: string }[];
    mentionAll?: boolean;
  }): Promise<MessageView> {
    if (!newContent?.trim()) throw new Error("Message content cannot be empty");

    const doc = await messageDocById(messageId);
    if (!doc) throw new Error("Message not found or you are not the author");
    if (doc.authorId !== clerkUserId) {
      throw new Error("Message not found or you are not the author");
    }

    const enc = encryptMessage(newContent.trim());
    const now = new Date().toISOString();
    const patch =
      doc.contentType === "text" || doc.contentType === "system"
        ? { content: enc.content }
        : { caption: enc.content };
    await this.rmwMessage(messageId, (d) => ({
      ...patch,
      iv: enc.iv,
      authTag: enc.authTag,
      isEdited: true,
      editedAt: now,
      encryptionVersion: (d.encryptionVersion ?? 1) + 1,
      mentions: mentions ?? [],
      mentionAll: mentionAll ?? false,
    }));
    return (await messageViewById(messageId))!;
  }

  /** Hard delete (author only) — mirrors deleteMessage. */
  async deleteMessage({
    messageId,
    clerkUserId,
  }: {
    messageId: string;
    clerkUserId: string;
  }): Promise<{ success: boolean; deletedMessageId: string }> {
    const doc = await messageDocById(messageId);
    if (!doc) throw new Error("Message not found or you are not the author");
    if (doc.authorId !== clerkUserId) {
      throw new Error("Message not found or you are not the author");
    }
    await messages().destroy(
      messageId,
      ((await messages().get(messageId)) as { _rev: string })._rev,
    );
    // A hard-deleted message is gone from unread counts and (possibly) the
    // chat-list preview.
    await cache.invalidateChat(doc.chatId);
    // Best-effort: remove the Cloudinary asset for hard-deleted media. Never
    // fails the request — a leftover is caught by the orphan-cleanup script.
    if (doc.cloudinaryPublicId) {
      void deleteFromCloudinary(doc.cloudinaryPublicId, doc.contentType);
    }
    return { success: true, deletedMessageId: messageId };
  }

  /** Soft delete (author only) + re-points the chat's lastMessage. */
  async softDeleteMessage({
    messageId,
    clerkUserId,
  }: {
    messageId: string;
    clerkUserId: string;
  }): Promise<{ success: boolean; messageId: string }> {
    const doc = await messageDocById(messageId);
    if (!doc) throw new Error("Message not found or you are not the author");
    if (doc.authorId !== clerkUserId) {
      throw new Error("Message not found or you are not the author");
    }

    await this.rmwMessage(messageId, () => ({
      isDeleted: true,
      deletedAt: new Date().toISOString(),
    }));

    // Re-point chat.lastMessage to the newest remaining non-deleted message.
    const newest = await messages().find({
      selector: { chatId: doc.chatId, isDeleted: false },
      sort: [{ createdAt: "desc" }, { _id: "desc" }],
      limit: 1,
      use_index: "by-chat-created",
    });
    const prevId = newest.docs.length > 0 ? newest.docs[0]!._id : null;
    const chatsDb = couch().db.use("chat_chats");
    const chatDoc = await chatsDb
      .get(doc.chatId)
      .catch((e) => (isNotFound(e) ? null : Promise.reject(e)));
    if (chatDoc) {
      await chatsDb
        .insert(
          {
            ...parseDoc(ChatDocSchema, chatDoc, "chat_chats", doc.chatId),
            lastMessage: prevId,
            lastMessageAt: prevId ? (asRecord(newest.docs[0]!).createdAt as string) : null,
          } as Record<string, unknown>,
          doc.chatId,
        )
        .catch(() => {});
    }

    // The chat list preview + unread counts changed (the deleted message is
    // excluded from both).
    await cache.invalidateChat(doc.chatId);

    return { success: true, messageId };
  }
}

export const messagesStore = new MessagesStore();
