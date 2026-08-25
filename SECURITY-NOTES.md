# Security notes

Hardening checklist and accepted-risk register for the chat monorepo.
Companion to the E2E design in `flutter-app/lib/services/dictionary_crypto.dart`
and the opaque-blob store in `backend/db/dictionary.store.ts`.

## Hardening checklist (manual, console-side)

These require action in external consoles — no code change enforces them.

### Firebase (project `flutter-chat-app-53d57`)

The API keys in `flutter-app/lib/firebase_options.dart` are public
identifiers, not secrets — but they should be restricted so a leaked key
can't be used from arbitrary clients:

- [ ] **Restrict keys by app**: Google Cloud Console → APIs & Services →
  Credentials → for each key add app restrictions (Android: package name
  `+` SHA-1 of the signing cert; Web: HTTP referrer allow-list).
- [ ] **API restrictions**: limit each key to Firebase Cloud Messaging /
  Firebase Installations (the only APIs FCM needs).
- [ ] **Enable App Check** (Play Integrity on Android, reCAPTCHA Enterprise
  on web) so FCM tokens can only be minted by genuine app builds. The
  Flutter side then adds `FirebaseAppCheck.instance.activate(...)` during
  Firebase init (`lib/services/push_wiring.dart`).

### Backend

- [x] Global rate limiting: `@fastify/rate-limit` (100 req/min keyed by
  auth userId or IP) covers `/upload` and every other route
  (`backend/server.ts`).
- [x] Uploads are auth-gated, capped at 10 MB, content-sniffed via
  `detectAllowedType` (client MIME never trusted), stored under random
  `public_id`s.

## Accepted risks (E2E dictionary)

The per-chat code-word dictionary is end-to-end encrypted: device X25519
keypairs never leave secure storage, the shared AES chat key exists in the
plaintext only client-side, and CouchDB stores opaque blobs. Consequences
we consciously accept:

1. **Any reader can rewrite the dictionary.** A member who knows the chat
   key (i.e. anyone who could read it anyway) can PUT a new blob that
   replaces all entries, or wraps that omit other members' current keys.
   The server cannot verify content without breaking E2E. Mitigations:
   - version monotonicity + `_rev` conflict retry (no accidental clobber);
   - wrap-coverage enforcement (409 unless every keyed member gets a wrap
     at their current device-key version — no silent lock-outs);
   - clients auto-recover stale wraps from their locally cached chat key
     (self-healing rekey).
   Full tamper-evidence would require signed entries (e.g. each save signed
   by the saver's long-term identity key) — out of scope.

2. **Server-side membership is trusted for reads.** The server decides who
   may fetch the ciphertext (chat membership). A server compromise exposes
   ciphertexts but not plaintext; it can, however, serve stale blobs
   (rollback). Clients mitigate display-wise with cached entries, but there
   is no cryptographic freshness proof.

3. **Offline cache at rest** is encrypted (Hive AES-256, key in platform
   secure storage — `ChatCache.open()`). Devices without usable secure
   storage fall back to an in-memory cache rather than writing plaintext.

4. **Multi-device keys are independent.** Each device registers its own
   X25519 key under a stable `deviceId` (`chat_users.deviceKeys`), so
   opening the dictionary on one device never stales another's wraps.
   Users who only ever had the legacy single user-level key map to the
   `"default"` device slot until they re-register per-device.

5. **Passphrase-locked dictionaries ("locked-v1") trade wrap security for
   shareability.** A locked dictionary replaces the device-key wraps with a
   single AES key derived from a shared passphrase (PBKDF2-HMAC-SHA256,
   client-chosen salt + iteration count, validated server-side to sane
   bounds). Consequences we consciously accept:
   - **Passphrase strength IS the security.** There is no attempt limiting
     (offline brute force is always possible against a fetched blob) and no
     server-side rate limit that could help — the server never sees the
     passphrase.
   - **Anyone with the blob can try passphrases**, and any member can PUT a
     re-encrypted blob (risk 1 above). The lock gates *display* and casual
     sharing, not a determined member.
   - **Owner reset without the old key is allowed by design** (authority =
     membership/admin, not the secret): it re-seals the dictionary with
     empty entries at a higher version, so old ciphertext remains on old
     versions only insofar as CouchDB keeps revisions.
   - KDF parameters (salt, iterations) are public by design; clients must
     treat them as untrusted input and enforce their own iteration floors.
