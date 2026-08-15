// Firestore-backed message store — phase 4 of the MongoDB → Firestore
// migration.
//
// Design:
//  - `messages/{messageId}` — one doc per message, keyed by chatId + authorId
//    (Clerk ID). Created with serverTimestamp for ordering.
//  - Cursor pagination: `before` is an opaque value (a message ID, matching
//    what the client round-trips via `nextCursor`). The cursor message's
//    createdAt becomes the `endBefore` bound — stable even if the collection
//    shifts between pages.
//  - Encryption round-trip is identical to the Mongo service: content/caption
//    are AES ciphertext on disk, decrypted only on read. The WS layer keeps
//    broadcasting the sender's plaintext, untouched by this store.
//  - Output shape mirrors the populated Mongoose message JSON, so the client
//    contract is unchanged.

import { FieldValue, FieldPath } from "firebase-admin/firestore";
import type { QueryDocumentSnapshot } from "firebase-admin/firestore";
import { firestore } from "./firestore.js";
import { getOrCreateUserByClerkId, getUserByClerkId } from "./users.store.js";
import { canSendMessage, getChatById, isUserInChat } from "./chats.store.js";
import { decryptMessage, encryptMessage } from "../utils/ecryptHelper.js";

export type MessageContentType =
  | "text"
  | "image"
  | "file"
  | "video"
  | "system";
export type MessageEvent =
  | "join"
  | "leave"
  | "kick"
  | "invite"
  | "room-update";

/** A message as returned to clients (mirrors the populated Mongo JSON). */
export interface MessageView {
  _id: string;
  content: string; // decrypted for text/system; URL for media
  // iv/authTag intentionally absent — the Mongo schema's toJSON strips them.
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
  /** Populated reply (mirrors the Mongo `.populate("replyTo")` output). */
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
}

interface MessageDoc {
  chatId: string;
  authorId: string;
  content: string;
  iv?: string;
  authTag?: string;
  encryptionVersion: number;
  contentType: MessageContentType;
  event?: MessageEvent;
  replyTo: string | null;
  isEdited: boolean;
  editedAt: Date | null;
  isDeleted: boolean;
  deletedAt: Date | null;
  /** Clerk IDs of users who hid this message "for me" (not broadcast). */
  deletedFor: string[];
  fileName: string;
  mimeType: string;
  fileSize: number;
  cloudinaryPublicId: string | null;
  caption: string | null;
  createdAt: Date;
}

const messages = () => firestore().collection("messages");

/** Firestore rejects `undefined` values — strip them before writing. */
function withoutUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

function toDate(v: unknown): Date {
  if (v instanceof Date) return v;
  if (v && typeof v === "object" && "toDate" in v) {
    return (v as { toDate(): Date }).toDate();
  }
  return new Date(0);
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Decrypts a message's content (text/system) or caption (media) for the
 * view, exactly like the Mongo service's read path. */
function decryptForView(doc: MessageDoc): {
  content: string;
  caption: string | null;
} {
  if (doc.contentType === "text" || doc.contentType === "system") {
    try {
      return {
        content: decryptMessage({
          content: doc.content,
          iv: doc.iv ?? "",
          authTag: doc.authTag ?? "",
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

function messageFromDoc(s: QueryDocumentSnapshot): MessageDoc {
  const d = s.data();
  return {
    chatId: d.chatId,
    authorId: d.authorId,
    content: d.content ?? "",
    iv: d.iv,
    authTag: d.authTag,
    encryptionVersion: d.encryptionVersion ?? 1,
    contentType: d.contentType ?? "text",
    event: d.event,
    replyTo: d.replyTo ?? null,
    isEdited: d.isEdited ?? false,
    editedAt: d.editedAt ? toDate(d.editedAt) : null,
    isDeleted: d.isDeleted ?? false,
    deletedAt: d.deletedAt ? toDate(d.deletedAt) : null,
    deletedFor: Array.isArray(d.deletedFor)
      ? (d.deletedFor as unknown[]).filter((x): x is string => typeof x === "string")
      : [],
    fileName: d.fileName ?? "",
    mimeType: d.mimeType ?? "",
    fileSize: d.fileSize ?? 0,
    cloudinaryPublicId: d.cloudinaryPublicId ?? null,
    caption: d.caption ?? null,
    createdAt: toDate(d.createdAt),
  };
}

async function authorView(clerkId: string): Promise<MessageView["author"]> {
  const user = await getUserByClerkId(clerkId);
  return {
    _id: clerkId,
    userId: clerkId,
    username: user?.username ?? "",
    profileImageUrl: user?.profileImageUrl ?? "",
  };
}

async function toMessageView(
  id: string,
  doc: MessageDoc,
): Promise<MessageView> {
  const { content, caption } = decryptForView(doc);
  const author = await authorView(doc.authorId);

  // Populate replyTo (content + author + createdAt), mirroring the Mongo
  // `.populate("replyTo")` output.
  let replyTo: MessageView["replyTo"] = null;
  if (doc.replyTo) {
    const rSnap = await messages().doc(doc.replyTo).get();
    if (rSnap.exists) {
      const rDoc = messageFromDoc(rSnap as QueryDocumentSnapshot);
      const rText = decryptForView(rDoc);
      replyTo = {
        _id: doc.replyTo,
        content: rText.content,
        author: await authorView(rDoc.authorId),
        createdAt: iso(rDoc.createdAt)!,
      };
    }
  }

  return {
    _id: id,
    content,
    encryptionVersion: doc.encryptionVersion,
    author,
    chat: doc.chatId,
    createdAt: iso(doc.createdAt)!,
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
  };
}

async function messageViewById(messageId: string): Promise<MessageView | null> {
  const snap = await messages().doc(messageId).get();
  if (!snap.exists) return null;
  return toMessageView(messageId, messageFromDoc(snap as QueryDocumentSnapshot));
}

/**
 * Fetches a page of messages newest-first with a "before" cursor, returning
 * them in chronological order (mirrors MessageService.getMessages).
 */
export async function getMessages(
  chatId: string,
  limit = 50,
  before?: string,
  forUserId?: string,
): Promise<{
  messages: MessageView[];
  hasMore: boolean;
  nextCursor: string | null;
}> {
  // Cursor rules (learned empirically against the emulator): the first page
  // must NOT combine a DESC orderBy with a cursor — cursors on descending
  // queries are applied as if ascending, returning the wrong page. So the
  // first page is a plain DESC fetch, and older pages query ASCENDING with
  // `endBefore(ts, id)` — correct on both the emulator and production.
  // Composite ordering (createdAt + doc id) keeps pages deterministic when
  // messages share a timestamp.
  const base = () =>
    messages()
      .where("chatId", "==", chatId)
      .where("isDeleted", "==", false);

  let snaps;
  let newestFirst = false;
  if (!before) {
    snaps = await base()
      .orderBy("createdAt", "desc")
      .orderBy(FieldPath.documentId(), "desc")
      .limit(limit + 1)
      .get();
    newestFirst = true;
  } else {
    // `before` is the opaque cursor the client round-trips (a message id, or
    // an ISO date for backward compatibility).
    const cursorSnap = await messages().doc(before).get();
    if (!cursorSnap.exists && Number.isNaN(Date.parse(before))) {
      // Unknown cursor (e.g. the message was hard-deleted since, or the
      // client sent a synthetic id). Fall back to the newest page rather
      // than 500 — the client dedupes overlapping messages by id.
      snaps = await base()
        .orderBy("createdAt", "desc")
        .orderBy(FieldPath.documentId(), "desc")
        .limit(limit + 1)
        .get();
      newestFirst = true;
    } else {
      let q = base()
        .orderBy("createdAt", "asc")
        .orderBy(FieldPath.documentId(), "asc")
        .limit(limit + 1);
      if (cursorSnap.exists) {
        const cursorCreatedAt = toDate(cursorSnap.data()!.createdAt);
        q = q.endBefore(cursorCreatedAt, before);
      } else {
        q = q.endBefore(new Date(Date.parse(before)));
      }
      snaps = await q.get();
    }
  }

  const docs = snaps.docs.map((s) => ({
    id: s.id,
    doc: messageFromDoc(s),
  }));
  const hasMore = docs.length === limit + 1;
  const page = hasMore ? docs.slice(0, limit) : docs;
  // "Delete for me": hide messages this user opted out of (post-filter;
  // pagination cursors stay based on the unfiltered page).
  const visible =
    forUserId == null
      ? page
      : page.filter(({ doc }) => !(doc.deletedFor ?? []).includes(forUserId));
  const views = await Promise.all(
    visible.map((d) => toMessageView(d.id, d.doc)),
  );

  // Chronological for the client: the desc path is newest-first and needs
  // reversing; the asc path is already oldest-first. The cursor for the next
  // older page is the oldest message of this page — page[0] in the asc path,
  // page[last] in the desc path.
  return {
    messages: newestFirst ? views.reverse() : views,
    hasMore,
    nextCursor: hasMore
      ? (newestFirst ? page[page.length - 1]! : page[0]!).id
      : null,
  };
}

/**
 * Hides a message from one user's own history ("delete for me"). Idempotent
 * (`arrayUnion`), never broadcasts, and leaves the chat's lastMessage alone —
 * other participants are unaffected. Any participant may hide any message.
 */
export async function markDeletedForUser({
  messageId,
  clerkUserId,
}: {
  messageId: string;
  clerkUserId: string;
}): Promise<{ success: boolean; messageId: string }> {
  const snap = await messages().doc(messageId).get();
  if (!snap.exists) throw new Error("Message not found");
  const doc = messageFromDoc(snap as QueryDocumentSnapshot);
  const chat = await getChatById(doc.chatId);
  if (!chat || !isUserInChat(chat, clerkUserId)) {
    throw new Error("Chat not found or user not authorized");
  }
  await messages().doc(messageId).update({
    deletedFor: FieldValue.arrayUnion(clerkUserId),
  });
  return { success: true, messageId };
}

/** All media messages in a chat, newest first (decrypted captions). */
export async function getMediaMessages(chatId: string): Promise<MessageView[]> {
  const snaps = await messages()
    .where("chatId", "==", chatId)
    .where("contentType", "in", ["image", "file", "video"])
    .orderBy("createdAt", "desc")
    .limit(200)
    .get();
  const views = await Promise.all(
    snaps.docs.map((s) => toMessageView(s.id, messageFromDoc(s))),
  );
  return views.reverse();
}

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
}

/**
 * Creates a message: verifies membership + send permission, encrypts text /
 * system content (or the caption for media), writes the message and bumps
 * the chat's lastMessage in one batch.
 */
export async function createMessage(
  input: CreateMessageInput,
): Promise<MessageView> {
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
  } = input;

  if (!content?.trim()) throw new Error("Message content cannot be empty");

  const author = await getOrCreateUserByClerkId(clerkUserId);
  const chat = await getChatById(chatId);
  if (!chat) throw new Error("Chat not found or user not authorized");
  if (!isUserInChat(chat, author.userId)) {
    throw new Error("Chat not found or user not authorized");
  }
  if (!canSendMessage(chat, author.userId)) {
    throw new Error("You do not have permission to send messages in this chat");
  }

  const common = {
    chatId,
    authorId: author.userId,
    replyTo: replyToMessageId || null,
    isEdited: false,
    editedAt: null,
    isDeleted: false,
    deletedAt: null,
    deletedFor: [],
    createdAt: new Date(0),
  };
  let doc: MessageDoc;
  if (contentType === "text" || contentType === "system") {
    const enc = encryptMessage(content.trim());
    doc = {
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
    if (!cloudinaryPublicId) throw new Error("cloudinaryPublicId is required for non-text messages");
    if (!fileName) throw new Error("filename is required for non-text messages");
    const captionEnc = caption ? encryptMessage(caption.trim()) : null;
    doc = {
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

  const ref = messages().doc();
  const now = FieldValue.serverTimestamp();
  const { iv, authTag, ...stored } = doc;
  await firestore()
    .batch()
    .set(ref, {
      ...withoutUndefined(stored),
      iv: iv ?? null,
      authTag: authTag ?? null,
      createdAt: now,
    })
    .update(firestore().collection("chats").doc(chatId), {
      lastMessage: ref.id,
      lastMessageAt: now,
      updatedAt: now,
    })
    .commit();

  return (await messageViewById(ref.id))!;
}

/** Re-encrypts a message's content (text) or caption (media). Author only. */
export async function editMessage({
  messageId,
  newContent,
  clerkUserId,
}: {
  messageId: string;
  newContent: string;
  clerkUserId: string;
}): Promise<MessageView> {
  if (!newContent?.trim()) throw new Error("Message content cannot be empty");

  const snap = await messages().doc(messageId).get();
  if (!snap.exists) throw new Error("Message not found or you are not the author");
  const doc = messageFromDoc(snap as QueryDocumentSnapshot);
  if (doc.authorId !== clerkUserId) {
    throw new Error("Message not found or you are not the author");
  }

  const enc = encryptMessage(newContent.trim());
  if (doc.contentType === "text" || doc.contentType === "system") {
    await messages().doc(messageId).update({
      content: enc.content,
      iv: enc.iv,
      authTag: enc.authTag,
      isEdited: true,
      editedAt: FieldValue.serverTimestamp(),
      encryptionVersion: FieldValue.increment(1),
    });
  } else {
    await messages().doc(messageId).update({
      caption: enc.content,
      iv: enc.iv,
      authTag: enc.authTag,
      isEdited: true,
      editedAt: FieldValue.serverTimestamp(),
      encryptionVersion: FieldValue.increment(1),
    });
  }
  return (await messageViewById(messageId))!;
}

/** Hard delete (author only) — mirrors deleteMessage. */
export async function deleteMessage({
  messageId,
  clerkUserId,
}: {
  messageId: string;
  clerkUserId: string;
}): Promise<{ success: boolean; deletedMessageId: string }> {
  const snap = await messages().doc(messageId).get();
  if (!snap.exists) throw new Error("Message not found or you are not the author");
  const doc = messageFromDoc(snap as QueryDocumentSnapshot);
  if (doc.authorId !== clerkUserId) {
    throw new Error("Message not found or you are not the author");
  }
  await messages().doc(messageId).delete();
  return { success: true, deletedMessageId: messageId };
}

/** Soft delete (author only) + re-points the chat's lastMessage. */
export async function softDeleteMessage({
  messageId,
  clerkUserId,
}: {
  messageId: string;
  clerkUserId: string;
}): Promise<{ success: boolean; messageId: string }> {
  const snap = await messages().doc(messageId).get();
  if (!snap.exists) throw new Error("Message not found or you are not the author");
  const doc = messageFromDoc(snap as QueryDocumentSnapshot);
  if (doc.authorId !== clerkUserId) {
    throw new Error("Message not found or you are not the author");
  }

  await messages().doc(messageId).update({
    isDeleted: true,
    deletedAt: FieldValue.serverTimestamp(),
  });

  // Re-point chat.lastMessage to the newest remaining non-deleted message.
  const newest = await messages()
    .where("chatId", "==", doc.chatId)
    .where("isDeleted", "==", false)
    .orderBy("createdAt", "desc")
    .limit(1)
    .get();
  const prevId = newest.empty ? null : newest.docs[0]!.id;
  await firestore().collection("chats").doc(doc.chatId).update({
    lastMessage: prevId,
    lastMessageAt: prevId ? newest.docs[0]!.data().createdAt : null,
  });

  return { success: true, messageId };
}
