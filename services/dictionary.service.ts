// Firestore-backed dictionary service — cutover (phase 7). Thin delegate
// over `db/dictionary.store.ts`. The class API is unchanged.

import {
  getDictionary as storeGetDictionary,
  saveDictionary as storeSaveDictionary,
  type DictionaryContext,
  type DictionaryPayload,
} from "../db/dictionary.store.js";

export { type DictionaryContext, type DictionaryPayload };

/**
 * The per-chat encrypted dictionary ("code words"). This service stores and
 * returns opaque blobs only — it never decrypts, since the chat AES key is
 * wrapped to member devices and never held server-side. All writes require
 * the caller to be a chat participant.
 */
export class DictionaryService {
  /** Returns the stored dictionary blob + per-member wraps (or null when
   * none yet — lazy init happens client-side on first use), plus the
   * participants needed to wrap the shared chat key for new members. */
  async getDictionary(
    chatId: string,
    clerkUserId: string,
  ): Promise<DictionaryContext> {
    return storeGetDictionary(chatId, clerkUserId);
  }

  /**
   * Stores a fully self-contained dictionary payload. The editing client is
   * trusted to have already re-encrypted the ciphertext with the per-chat
   * key and re-wrapped that key for every current participant. Any member
   * may save; version must strictly increase for change propagation.
   */
  async saveDictionary(
    chatId: string,
    clerkUserId: string,
    payload: DictionaryPayload,
  ): Promise<{ version: number }> {
    return storeSaveDictionary(chatId, clerkUserId, payload);
  }
}
