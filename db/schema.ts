// Runtime validation for CouchDB documents (zod).
//
// The store interfaces (`CouchUser`, `ChatDoc`, `MessageDoc`, …) are
// compile-time only; these schemas enforce the same shapes at runtime so a
// corrupt/malformed document fails loudly (DocValidationError) instead of
// silently defaulting through the old `?? ""` casters. Field sets mirror the
// on-disk docs exactly, including the `_id`/`_rev` CouchDB adds and the
// optional `dictionary`/`dictionaryWraps` blobs on chat docs.

import { z } from "zod";

// ── Errors + helpers ─────────────────────────────────────────────────────

/** Thrown when a stored doc fails its shape schema. */
export class DocValidationError extends Error {
  readonly db: string;
  readonly docId: string;
  readonly issues: z.ZodIssue[];

  constructor(db: string, docId: string, issues: z.ZodIssue[]) {
    super(
      `Invalid ${db} document ${docId}: ` +
        issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "),
    );
    this.name = "DocValidationError";
    this.db = db;
    this.docId = docId;
    this.issues = issues;
  }
}

/** Whether a nano error is a plain "doc not found" (404) — the only read
 * error a caller should swallow. Everything else (including
 * `DocValidationError`) must propagate. */
export function isNotFound(err: unknown): boolean {
  const e = err as { statusCode?: number; error?: string };
  return e?.statusCode === 404 || e?.error === "not_found";
}

/** Parses a raw nano doc against [schema], throwing `DocValidationError`
 * with the doc's id on mismatch. */
export function parseDoc<S extends z.ZodTypeAny>(
  schema: S,
  raw: unknown,
  db: string,
  docId: string,
): z.infer<S> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new DocValidationError(db, docId, result.error.issues);
  }
  return result.data;
}

// ── Enums (mirror the store-level unions) ────────────────────────────────

const ChatAccess = z.enum(["direct", "private", "public", "protected"]);
const ChatSendPolicy = z.enum(["everyone", "admins"]);
const MemberRole = z.enum(["owner", "admin", "member", "guest"]);
const MessageContentType = z.enum(["text", "image", "file", "video", "audio", "system"]);
const MessageEvent = z.enum(["join", "leave", "kick", "invite", "room-update", "friend-removed", "mute", "unmute"]);
const FriendRequestStatus = z.enum(["pending", "accepted", "declined", "cancelled"]);
const JoinRequestStatus = z.enum(["pending", "approved", "rejected"]);

// ── Document schemas ─────────────────────────────────────────────────────

/** Dictionary wrap (stored in `chat_doc.dictionaryWraps`). One per member
 * device; wraps without a deviceId target the legacy user-level key. */
export const DictionaryWrapSchema = z
  .object({
    userId: z.string(),
    /** Registered device the wrap targets ("default" = legacy single key). */
    deviceId: z.string().optional(),
    deviceKeyVersion: z.number(),
    encKey: z.string(),
    iv: z.string(),
    authTag: z.string(),
    wrapPub: z.string(),
  })
  .strict();

/** One registered device key of a user (dictionary E2E). Lives in
 * `chat_users.deviceKeys[deviceId]`; the legacy single key maps to
 * `"default"`. */
export const DeviceKeySchema = z
  .object({
    publicKey: z.string(),
    version: z.number(),
    updatedAt: z.string(),
  })
  .strict();

/** KDF parameters of a passphrase-locked dictionary ("locked-v1"). The
 * salt and iteration count are public by design — secrecy lives entirely
 * in the passphrase. */
export const DictionaryKdfSchema = z
  .object({
    alg: z.literal("pbkdf2-sha256"),
    /** Base64 salt (16 random bytes from the client). */
    salt: z.string(),
    iterations: z.number(),
  })
  .strict();

/**
 * Two dictionary formats share the wire/storage shape:
 * - legacy: AES blob under a wrapped shared chat key (`wraps` required).
 * - "locked-v1": AES blob under a passphrase-derived key (`format` + `kdf`
 *   set, no wraps — possession of the passphrase IS access).
 */
export const DictionaryPayloadSchema = z.union([
  z
    .object({
      ciphertext: z.string(),
      iv: z.string(),
      authTag: z.string(),
      version: z.number(),
      wraps: z.array(DictionaryWrapSchema),
    })
    .strict(),
  z
    .object({
      ciphertext: z.string(),
      iv: z.string(),
      authTag: z.string(),
      version: z.number(),
      format: z.literal("locked-v1"),
      kdf: DictionaryKdfSchema,
    })
    .strict(),
]);

/** What's stored on the chat doc — `saveDictionary` splits the legacy
 * payload, keeping `wraps` in `dictionaryWraps` and re-joining on read;
 * locked payloads carry their KDF metadata inline and have no wraps. */
export const StoredDictionarySchema = z.union([
  z
    .object({
      ciphertext: z.string(),
      iv: z.string(),
      authTag: z.string(),
      version: z.number(),
    })
    .strict(),
  z
    .object({
      ciphertext: z.string(),
      iv: z.string(),
      authTag: z.string(),
      version: z.number(),
      format: z.literal("locked-v1"),
      kdf: DictionaryKdfSchema,
    })
    .strict(),
]);

/** `chat_users` doc (doc id = Clerk user id). */
export const CouchUserSchema = z
  .object({
    _id: z.string(),
    userId: z.string(),
    email: z.string(),
    username: z.string(),
    profileImageUrl: z.string(),
    friends: z.array(z.string()),
    /** Clerk ids this user has blocked (spec §14 "Blocked Users"). */
    blocked: z.array(z.string()).default([]),
    deviceToken: z.string(),
    /** Legacy single device key (pre per-device registry). Read-only after
     * migration: new registrations go into `deviceKeys`. */
    encPublicKey: z.string(),
    encPublicKeyVersion: z.number(),
    /** Per-device registered public keys for the E2E dictionary. */
    deviceKeys: z.record(z.string(), DeviceKeySchema).optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    _rev: z.string().optional(),
  })
  .strict();

/** `chat_usernames` claim doc (doc id = normalized username). */
export const UsernameClaimSchema = z
  .object({
    _id: z.string(),
    userId: z.string(),
    _rev: z.string().optional(),
  })
  .strict();

/** `chat_chats` doc. */
export const ChatDocSchema = z
  .object({
    _id: z.string(),
    name: z.string(),
    description: z.string().default(""),
    access: ChatAccess,
    createdBy: z.string(),
    inviteCode: z.string().nullable(),
    dmKey: z.string().nullable(),
    pictureUrl: z.string().nullable().optional(),
    canSendMessages: ChatSendPolicy,
    lastMessage: z.string().nullable(),
    lastMessageAt: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    dictionary: StoredDictionarySchema.optional(),
    dictionaryWraps: z.array(DictionaryWrapSchema).optional(),
    _rev: z.string().optional(),
  })
  .strict();

/** `chat_members` doc (doc id = `chatId:userId`). */
export const MemberDocSchema = z
  .object({
    _id: z.string(),
    chatId: z.string(),
    userId: z.string(),
    role: MemberRole,
    mutedUntil: z.string().nullable(),
    // Self-mute expiry ("notifications only" mute). Null/absent = not muted.
    selfMutedUntil: z.string().nullable().default(null),
    // Deprecated pre-duration flag on legacy docs; kept optional so old
    // member docs still parse. New code reads only `selfMutedUntil`.
    mutedByUser: z.boolean().optional(),
    lastReadMessage: z.string().nullable(),
    lastReadAt: z.string().nullable(),
    joinedAt: z.string(),
    _rev: z.string().optional(),
  })
  .strict();

/** `chat_messages` doc. */
export const MessageDocSchema = z
  .object({
    _id: z.string(),
    chatId: z.string(),
    authorId: z.string(),
    content: z.string(),
    iv: z.string().optional(),
    authTag: z.string().optional(),
    encryptionVersion: z.number(),
    contentType: MessageContentType,
    event: MessageEvent.optional(),
    replyTo: z.string().nullable(),
    isEdited: z.boolean(),
    editedAt: z.string().nullable(),
    isDeleted: z.boolean(),
    deletedAt: z.string().nullable(),
    deletedFor: z.array(z.string()),
    fileName: z.string(),
    mimeType: z.string(),
    fileSize: z.number(),
    cloudinaryPublicId: z.string().nullable(),
    caption: z.string().nullable(),
    /** Forward provenance — a copy of a message from another chat. */
    forwardedFrom: z
      .object({
        chatId: z.string(),
        messageId: z.string(),
        authorId: z.string(),
        username: z.string(),
      })
      .nullable()
      .optional(),
    /** Resolved @mentions (server-side on send): members mentioned by name.
     * `mentionAll` is true when the content contained `@all`. Both default
     * so legacy docs parse unchanged. */
    mentions: z.array(z.object({ userId: z.string(), username: z.string() })).default([]),
    mentionAll: z.boolean().default(false),
    createdAt: z.string(),
    _rev: z.string().optional(),
  })
  .strict();

/** `chat_friendrequests` doc (doc id = sorted `from_to` pair). */
export const FriendRequestDocSchema = z
  .object({
    _id: z.string(),
    from: z.string(),
    to: z.string(),
    status: FriendRequestStatus,
    message: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    respondedAt: z.string().nullable(),
    _rev: z.string().optional(),
  })
  .strict();

/** `chat_chatrequests` doc (doc id = `chatId_userId`). */
export const JoinRequestDocSchema = z
  .object({
    _id: z.string(),
    chatId: z.string(),
    userId: z.string(),
    status: JoinRequestStatus,
    createdAt: z.string(),
    updatedAt: z.string(),
    _rev: z.string().optional(),
  })
  .strict();

// ── Doc-shape types (single source of truth) ─────────────────────────────
// Every on-disk document shape is derived from its zod schema, so the
// store-level interfaces and the runtime validation can never drift apart.
// The stores import these (and re-export the public ones) instead of
// re-declaring the fields.

export type CouchUserDoc = z.infer<typeof CouchUserSchema>;
export type UsernameClaimDoc = z.infer<typeof UsernameClaimSchema>;
export type ChatDoc = z.infer<typeof ChatDocSchema>;
export type MemberDoc = z.infer<typeof MemberDocSchema>;
export type MessageDoc = z.infer<typeof MessageDocSchema>;
export type FriendRequestDoc = z.infer<typeof FriendRequestDocSchema>;
export type JoinRequestDoc = z.infer<typeof JoinRequestDocSchema>;
/** A dictionary wrap entry (`chat_doc.dictionaryWraps`). */
export type DictionaryWrap = z.infer<typeof DictionaryWrapSchema>;
/** KDF parameters of a passphrase-locked dictionary. */
export type DictionaryKdf = z.infer<typeof DictionaryKdfSchema>;
/** The wire payload (saveDictionary input / getDictionary output). */
export type DictionaryPayload = z.infer<typeof DictionaryPayloadSchema>;
/** The dictionary blob stored on the chat doc (wraps live separately). */
export type StoredDictionary = z.infer<typeof StoredDictionarySchema>;
