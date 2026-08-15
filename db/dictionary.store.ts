// Firestore-backed dictionary store — phase 6 of the MongoDB → Firestore
// migration. The encrypted per-chat dictionary stays embedded in the chat
// doc (same as the Mongo design), read/written by this store only.
//
// All payloads are opaque (E2E): the server never decrypts. Size caps and
// the strictly-increasing version rule mirror `services/dictionary.service.ts`.

import { FieldValue } from "firebase-admin/firestore";
import { firestore } from "./firestore.js";
import { getChatById, isUserInChat } from "./chats.store.js";
import { getUserByClerkId } from "./users.store.js";

const MAX_DICTIONARY_BLOB = 64 * 1024; // ciphertext blob (base64)
const MAX_WRAP_BLOB = 1024; // single wrapped key (base64)
const MAX_WRAPS = 100; // members per chat

export interface DictionaryWrapInput {
  userId: string;
  deviceKeyVersion: number;
  encKey: string;
  iv: string;
  authTag: string;
  wrapPub: string;
}

export interface DictionaryPayload {
  ciphertext: string;
  iv: string;
  authTag: string;
  version: number;
  wraps: DictionaryWrapInput[];
}

export interface DictionaryContext {
  dictionary: {
    ciphertext: string;
    iv: string;
    authTag: string;
    version: number;
    wraps: DictionaryWrapInput[];
  } | null;
  participants: {
    userId: string;
    clerkId: string;
    username: string;
    encPublicKey: string;
    encPublicKeyVersion: number;
  }[];
}

const chatDoc = (chatId: string) =>
  firestore().collection("chats").doc(chatId);
const members = (chatId: string) => chatDoc(chatId).collection("members");

function validatePayload(payload: DictionaryPayload): void {
  if (!payload || typeof payload.ciphertext !== "string") {
    throw new Error("Dictionary payload is required");
  }
  if (payload.ciphertext.length > MAX_DICTIONARY_BLOB) {
    throw new Error("Dictionary payload too large");
  }
  if (
    !payload.version ||
    !Number.isInteger(payload.version) ||
    payload.version < 1
  ) {
    throw new Error("dictionary.version must be a positive integer");
  }
  if (!Array.isArray(payload.wraps) || payload.wraps.length > MAX_WRAPS) {
    throw new Error("dictionary.wraps must be an array");
  }
  for (const w of payload.wraps) {
    if (
      typeof w.userId !== "string" ||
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
export async function getDictionary(
  chatId: string,
  clerkUserId: string,
): Promise<DictionaryContext> {
  const chat = await getChatById(chatId);
  if (!chat) throw new Error("Chat not found");
  if (!isUserInChat(chat, clerkUserId)) {
    throw new Error("You are not a member of this chat");
  }

  const memberSnaps = await members(chatId).get();
  const participants: DictionaryContext["participants"] = [];
  for (const s of memberSnaps.docs) {
    const userId = s.id;
    const user = await getUserByClerkId(userId);
    participants.push({
      userId,
      clerkId: userId,
      username: user?.username ?? "",
      encPublicKey: user?.encPublicKey ?? "",
      encPublicKeyVersion: user?.encPublicKeyVersion ?? 0,
    });
  }

  const snap = await chatDoc(chatId).get();
  const dict = snap.data()?.dictionary;
  if (!dict) return { dictionary: null, participants };

  const wraps = (snap.data()?.dictionaryWraps ?? []) as DictionaryWrapInput[];
  return {
    dictionary: {
      ciphertext: dict.ciphertext,
      iv: dict.iv,
      authTag: dict.authTag,
      version: dict.version,
      wraps: wraps.map((w) => ({
        userId: w.userId,
        deviceKeyVersion: w.deviceKeyVersion,
        encKey: w.encKey,
        iv: w.iv,
        authTag: w.authTag,
        wrapPub: w.wrapPub,
      })),
    },
    participants,
  };
}

/**
 * Stores a fully self-contained dictionary payload. Any member may save;
 * the version must strictly increase (checked atomically so concurrent
 * saves can't clobber each other).
 */
export async function saveDictionary(
  chatId: string,
  clerkUserId: string,
  payload: DictionaryPayload,
): Promise<{ version: number }> {
  validatePayload(payload);

  const chat = await getChatById(chatId);
  if (!chat) throw new Error("Chat not found");
  if (!isUserInChat(chat, clerkUserId)) {
    throw new Error("You are not a member of this chat");
  }

  await firestore().runTransaction(async (tx) => {
    const ref = chatDoc(chatId);
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error("Chat not found");
    const storedVersion = (snap.data()?.dictionary?.version as number) ?? 0;
    if (payload.version <= storedVersion) {
      throw new Error("dictionary.version must be newer than the stored one");
    }
    tx.update(ref, {
      dictionary: {
        ciphertext: payload.ciphertext,
        iv: payload.iv,
        authTag: payload.authTag,
        version: payload.version,
      },
      dictionaryWraps: payload.wraps.map((w) => ({
        userId: w.userId,
        deviceKeyVersion: w.deviceKeyVersion,
        encKey: w.encKey,
        iv: w.iv,
        authTag: w.authTag,
        wrapPub: w.wrapPub,
      })),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  return { version: payload.version };
}
