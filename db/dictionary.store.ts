// CouchDB-backed dictionary store (migration from Firestore — see tasks.md).
// The encrypted per-chat dictionary stays embedded in the chat doc
// (`chat_chats/{chatId}.dictionary` + `.dictionaryWraps`), read/written by
// this store only.
//
// All payloads are opaque (E2E): the server never decrypts. Size caps and
// the strictly-increasing version rule mirror `services/dictionary.service.ts`.
//
// Atomicity: Firestore's transaction becomes a read-modify-write on the chat
// doc with `_rev` + conflict retry — the version check and the write happen
// in one PUT, so concurrent saves can't clobber each other.

import { couch } from "./couch.js";
import * as cache from "./cache.js";
import { isConflict } from "./db-util.js";
import type { DictionaryKdf, DictionaryPayload, DictionaryWrap, StoredDictionary } from "./schema.js";
import { ChatDocSchema, MemberDocSchema, isNotFound, parseDoc } from "./schema.js";
import { chatsStore } from "./chats.store.js";
import { usersStore } from "./users.store.js";

// Doc-shape types live in db/schema.ts (single source of truth) — re-export
// the public ones so existing importers of this store keep working.
export type { DictionaryPayload, DictionaryWrap } from "./schema.js";

const MAX_DICTIONARY_BLOB = 64 * 1024; // ciphertext blob (base64)
const MAX_WRAP_BLOB = 1024; // single wrapped key (base64)
const MAX_WRAPS = 100; // members per chat
const MIN_KDF_ITERATIONS = 50_000;
const MAX_KDF_ITERATIONS = 10_000_000;

/** Whether [payload] is a passphrase-locked ("locked-v1") dictionary. */
export function isLockedPayload(
  payload: DictionaryPayload,
): payload is Extract<DictionaryPayload, { format: "locked-v1" }> {
  return "format" in payload && payload.format === "locked-v1";
}

/**
 * Thrown when a dictionary save races another save and its version is no
 * longer the newest. Mapped to HTTP 409 in the route so clients can recover
 * (merge + retry) instead of treating it as a server error.
 */
export class DictionaryVersionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DictionaryVersionConflictError";
  }
}

/**
 * Thrown when a save's wrap set doesn't cover every registered member
 * device at its current key version. Mapped to HTTP 422 — distinct from
 * the version-conflict 409 so clients don't mistake a coverage problem
 * for a concurrent save and retry into the same wall.
 */
export class DictionaryCoverageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DictionaryCoverageError";
  }
}

export interface DictionaryContext {
  dictionary: {
    ciphertext: string;
    iv: string;
    authTag: string;
    version: number;
    wraps: DictionaryWrap[];
    /** Present only for passphrase-locked ("locked-v1") dictionaries. */
    format?: "locked-v1";
    kdf?: DictionaryKdf;
  } | null;
  participants: {
    userId: string;
    clerkId: string;
    username: string;
    /** Registered device this entry targets ("default" = legacy single key). */
    deviceId: string;
    encPublicKey: string;
    encPublicKeyVersion: number;
  }[];
}

const CHATS = "chat_chats";
const MEMBERS = "chat_members";

const chats = () => couch().db.use(CHATS);
const members = () => couch().db.use(MEMBERS);

/**
 * Chat membership including the DM edge case: a DM's doc ID is the sorted
 * `clerkIdA_clerkIdB` dmKey, so when the member docs (and therefore the
 * ChatView participants) are missing, membership can still be proven from
 * the dmKey itself.
 */
function isChatMember(chat: { participants: { user: { userId: string } }[]; dmKey: string | null }, clerkId: string): boolean {
  if (chat.participants.some((p) => p.user.userId === clerkId)) return true;
  // dmKey is `<clerkIdA>_<clerkIdB>` (sorted); clerk ids may contain
  // underscores, so match by delimiter-anchored prefix/suffix.
  const dmKey = chat.dmKey;
  if (typeof dmKey !== "string") return false;
  return dmKey.startsWith(`${clerkId}_`) || dmKey.endsWith(`_${clerkId}`);
}

function validatePayload(payload: DictionaryPayload): void {
  if (!payload || typeof payload.ciphertext !== "string") {
    throw new Error("Dictionary payload is required");
  }
  if (payload.ciphertext.length > MAX_DICTIONARY_BLOB) {
    throw new Error("Dictionary payload too large");
  }
  if (!payload.version || !Number.isInteger(payload.version) || payload.version < 1) {
    throw new Error("dictionary.version must be a positive integer");
  }
  if (isLockedPayload(payload)) {
    const { kdf } = payload;
    if (
      !kdf ||
      kdf.alg !== "pbkdf2-sha256" ||
      typeof kdf.salt !== "string" ||
      kdf.salt.length === 0 ||
      kdf.salt.length > 256 ||
      !Number.isInteger(kdf.iterations) ||
      kdf.iterations < MIN_KDF_ITERATIONS ||
      kdf.iterations > MAX_KDF_ITERATIONS
    ) {
      throw new Error("Invalid dictionary lock KDF parameters");
    }
    return;
  }
  if (!Array.isArray(payload.wraps) || payload.wraps.length > MAX_WRAPS) {
    throw new Error("dictionary.wraps must be an array");
  }
  for (const w of payload.wraps) {
    if (
      typeof w.userId !== "string" ||
      (w.deviceId !== undefined && typeof w.deviceId !== "string") ||
      typeof w.deviceKeyVersion !== "number" ||
      typeof w.encKey !== "string" ||
      typeof w.iv !== "string" ||
      typeof w.authTag !== "string" ||
      typeof w.wrapPub !== "string" ||
      w.encKey.length > MAX_WRAP_BLOB
    ) {
      throw new Error("Invalid dictionary wrap entry");
    }
  }
}

/**
 * Returns the stored dictionary blob + per-member wraps (or null when the
 * chat has none yet — lazy init happens client-side), plus participants
 * with their registered device keys so clients can wrap the chat key.
 */
export class DictionaryStore {
  async getDictionary(chatId: string, clerkUserId: string): Promise<DictionaryContext> {
    const chat = await chatsStore.getChatById(chatId);
    if (!chat) throw new Error("Chat not found");
    if (!isChatMember(chat, clerkUserId)) {
      throw new Error("You are not a member of this chat");
    }

    const participants = await this.loadParticipants(chatId, clerkUserId);

    const chatDoc = await chats()
      .get(chatId)
      .catch((e) => (isNotFound(e) ? null : Promise.reject(e)));
    if (!chatDoc) return { dictionary: null, participants };
    const d = parseDoc(ChatDocSchema, chatDoc, CHATS, chatId);
    const dict = d.dictionary;
    if (!dict) return { dictionary: null, participants };

    if ("format" in dict && dict.format === "locked-v1") {
      return {
        dictionary: {
          ciphertext: dict.ciphertext,
          iv: dict.iv,
          authTag: dict.authTag,
          version: dict.version,
          wraps: [],
          format: dict.format,
          kdf: dict.kdf,
        },
        participants,
      };
    }

    const wraps = ((d.dictionaryWraps ?? []) as DictionaryWrap[]).map((w) => ({
      userId: w.userId,
      deviceId: w.deviceId,
      deviceKeyVersion: w.deviceKeyVersion,
      encKey: w.encKey,
      iv: w.iv,
      authTag: w.authTag,
      wrapPub: w.wrapPub,
    }));

    return {
      dictionary: {
        ciphertext: dict.ciphertext,
        iv: dict.iv,
        authTag: dict.authTag,
        version: dict.version,
        wraps,
      },
      participants,
    };
  }

  /**
   * All chat members expanded per registered device (one entry per member
   * device), so clients wrap the chat key for every device individually.
   * Members whose keys aren't registered yet are omitted. Falls back to
   * the chat doc's participant list when no member docs exist (defensive
   * for DMs created before the member-doc era).
   */
  async loadParticipants(chatId: string, clerkUserId?: string): Promise<DictionaryContext["participants"]> {
    // Members via `_all_docs` range scan on the `chatId:` doc-id prefix.
    const memberRes = await members().list({
      startkey: `${chatId}:`,
      endkey: `${chatId}:\ufff0`,
      include_docs: true,
    });
    let memberIds = memberRes.rows
      .filter((row) => row.doc)
      .map((row) => parseDoc(MemberDocSchema, row.doc, MEMBERS, row.id).userId);
    if (memberIds.length === 0) {
      // No member docs (defensive: DMs created before the member-doc era).
      // The ChatView participants derive from those same docs, so when they
      // are empty too, reconstruct membership from the dmKey + caller.
      const chat = await chatsStore.getChatById(chatId).catch(() => null);
      memberIds = chat?.participants.map((p) => p.user.userId.toString()) ?? [];
      const dmKey = chat?.dmKey;
      if (
        memberIds.length === 0 &&
        chat &&
        typeof dmKey === "string" &&
        clerkUserId != null &&
        (dmKey.startsWith(`${clerkUserId}_`) || dmKey.endsWith(`_${clerkUserId}`))
      ) {
        const other = dmKey.startsWith(`${clerkUserId}_`)
          ? dmKey.slice(clerkUserId.length + 1)
          : dmKey.slice(0, dmKey.length - clerkUserId.length - 1);
        memberIds = [clerkUserId, other];
      }
      if (memberIds.length > 0) {
        console.info(
          `[dictionary] chat ${chatId}: no member docs — reconstructed ${memberIds.length} participants`,
        );
      }
    }
    const participants: DictionaryContext["participants"] = [];
    for (const userId of memberIds) {
      const user = await usersStore.getUserByClerkId(userId);
      if (!user) continue;
      const username = user.username ?? "";
      for (const device of await usersStore.getUserDevices(userId)) {
        participants.push({
          userId,
          clerkId: userId,
          username,
          deviceId: device.deviceId,
          encPublicKey: device.encPublicKey,
          encPublicKeyVersion: device.encPublicKeyVersion,
        });
      }
    }
    return participants;
  }

  /**
   * Stores a fully self-contained dictionary payload. Any member may save;
   * the version must strictly increase — checked inside the same RMW that
   * writes the chat doc (version check + PUT with `_rev`), with conflict
   * retry so concurrent saves can't clobber each other.
   *
   * Wrap coverage: every member with a registered device key must receive a
   * wrap at their current key version, so a save can never silently lock
   * other members out. A violation is reported as a version conflict (409)
   * — the saver's view of the participants was stale; they re-fetch, wrap
   * for everyone and retry.
   */
  async saveDictionary(
    chatId: string,
    clerkUserId: string,
    payload: DictionaryPayload,
  ): Promise<{ version: number }> {
    validatePayload(payload);

    const chat = await chatsStore.getChatById(chatId);
    if (!chat) throw new Error("Chat not found");
    if (!isChatMember(chat, clerkUserId)) {
      throw new Error("You are not a member of this chat");
    }

    const participants = await this.loadParticipants(chatId, clerkUserId);

    const locked = isLockedPayload(payload);

    // Wrap coverage applies only to legacy (chat-key wrapped) payloads: a
    // locked dictionary grants access purely via the passphrase, so there
    // is nothing to wrap and no coverage to prove.
    const wrapsByDevice = new Map(
      (!locked ? payload.wraps : []).map((w) => [`${w.userId}\u0000${w.deviceId ?? "default"}`, w]),
    );
    if (!locked) {
      for (const p of participants) {
        let wrap = wrapsByDevice.get(`${p.userId}\u0000${p.deviceId}`);
        if (!wrap || wrap.deviceKeyVersion !== p.encPublicKeyVersion) {
          // Transition rule: a deviceId-less wrap was made against the
          // pre-registry user-level key. It covers a device that adopted that
          // key (same public key → same version) so pre-registry dictionaries
          // stay readable/savable right after the upgrade.
          const legacy = wrapsByDevice.get(`${p.userId}\u0000default`);
          if (
            legacy &&
            legacy.deviceId === undefined &&
            p.deviceId !== "default" &&
            legacy.deviceKeyVersion === p.encPublicKeyVersion
          ) {
            wrap = legacy;
            console.info(
              `[dictionary] chat ${chatId}: legacy wrap accepted for ${p.userId}/${p.deviceId} (v${p.encPublicKeyVersion})`,
            );
          }
        }
        if (!wrap || wrap.deviceKeyVersion !== p.encPublicKeyVersion) {
          console.info(
            `[dictionary] chat ${chatId}: coverage miss ${p.userId}/${p.deviceId} ` +
              `expected v${p.encPublicKeyVersion}, client sent ` +
              `${wrap ? `v${wrap.deviceKeyVersion}` : "nothing"} ` +
              `(participants=${participants.length}, wraps=${payload.wraps.length})`,
          );
          throw new DictionaryCoverageError(
            `dictionary.wraps must cover ${p.userId}/${p.deviceId} at their current device-key version`,
          );
        }
      }
    }

    const dictionary: StoredDictionary = locked
      ? {
          ciphertext: payload.ciphertext,
          iv: payload.iv,
          authTag: payload.authTag,
          version: payload.version,
          format: payload.format,
          kdf: payload.kdf,
        }
      : {
          ciphertext: payload.ciphertext,
          iv: payload.iv,
          authTag: payload.authTag,
          version: payload.version,
        };
    const dictionaryWraps = locked
      ? undefined
      : payload.wraps.map((w) => ({
          userId: w.userId,
          ...(w.deviceId !== undefined ? { deviceId: w.deviceId } : {}),
          deviceKeyVersion: w.deviceKeyVersion,
          encKey: w.encKey,
          iv: w.iv,
          authTag: w.authTag,
          wrapPub: w.wrapPub,
        }));

    for (let attempt = 0; attempt < 3; attempt++) {
      const chatDoc = await chats()
        .get(chatId)
        .catch((e) => (isNotFound(e) ? null : Promise.reject(e)));
      if (!chatDoc) throw new Error("Chat not found");
      const r = parseDoc(ChatDocSchema, chatDoc, CHATS, chatId);
      const storedVersion = r.dictionary?.version ?? 0;
      if (payload.version <= storedVersion) {
        throw new DictionaryVersionConflictError(
          "dictionary.version must be newer than the stored one",
        );
      }
      try {
        const doc = { ...r, dictionary, updatedAt: new Date().toISOString() } as Record<
          string,
          unknown
        >;
        if (locked) {
          // A locked dictionary has no wraps — drop any stale set left over
          // from the chat's legacy era instead of carrying it forward.
          delete doc.dictionaryWraps;
        } else {
          doc.dictionaryWraps = dictionaryWraps;
        }
        await chats().insert(doc, chatId);
        // The dictionary lives on the chat doc (updatedAt changed too).
        await cache.invalidateChat(chatId);
        return { version: payload.version };
      } catch (err) {
        if (!isConflict(err)) throw err;
        // Concurrent save won — re-read and re-check the version.
      }
    }
    throw new DictionaryVersionConflictError(
      `Could not save dictionary for chat ${chatId}: too many conflicts`,
    );
  }
}

export const dictionaryStore = new DictionaryStore();
