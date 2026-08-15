# CouchDB Migration — Firestore → CouchDB (local)

Status: **planned** — migration of the data layer from Firestore to a local
CouchDB (Docker, `http://admin:yourpassword@localhost:5984`, v3.5.2).

Decisions (confirmed):
- **Replace Firestore in place** — `db/*.store.ts` rewritten to CouchDB with
  identical exported signatures; `db/firestore.ts` + Firestore config removed.
  `firebase-admin` stays **only** for FCM push (`services/push.service.ts`).
- **Fresh start** — no migration of existing local data; smoke scripts rebuild it.
- **Local CouchDB via Docker** — already running (container
  `interesting_mendeleev`, volume-persisted, port 5984).

## Target document model — 7 DBs, one per entity

| CouchDB DB | `_id` | Body highlights |
|---|---|---|
| `chat_users` | Clerk ID | userId, email, username, profileImageUrl, friends[], deviceToken, encPublicKey(+Version), createdAt/updatedAt (ISO) |
| `chat_usernames` | username | `{ userId }` — uniqueness by doc-id (PUT → 409 = taken) |
| `chat_chats` | chatId (uuid) or dmKey | name, access, createdBy, inviteCode, dmKey, canSendMessages, lastMessage, lastMessageAt, createdAt/updatedAt, dictionary, dictionaryWraps |
| `chat_members` | `chatId:userId` | chatId, userId, role, mutedUntil, lastReadMessage, lastReadAt, joinedAt |
| `chat_messages` | `crypto.randomUUID()` | chatId, authorId, content, iv, authTag, encryptionVersion, contentType, event, replyTo, isEdited/editedAt, isDeleted/deletedAt, deletedFor[], fileName, mimeType, fileSize, cloudinaryPublicId, caption, createdAt (ISO) |
| `chat_friendRequests` | sorted `a_b` | from, to, status, message, createdAt, updatedAt, respondedAt |
| `chat_chatRequests` | `chatId_userId` | chatId, userId, status, createdAt, updatedAt |

Mango indexes (created idempotently in `initCouch()`):
- `chat_users`: `username` (prefix search)
- `chat_chats`: `name`, `access`
- `chat_messages`: `["chatId","isDeleted","createdAt","_id"]`,
  `["chatId","contentType","createdAt"]`
- `chat_members`: `userId`
- `chat_friendRequests`: `["to","status"]`, `["from","status"]`
- `chat_chatRequests`: `["chatId","status","createdAt"]`

## Firestore transaction → CouchDB replacement map

| Firestore atomic op | CouchDB approach |
|---|---|
| Username claim (create/rename) | `_id` = username; `PUT` → **409 conflict** = taken → next candidate / error |
| `getOrCreateDM` | `_id` = dmKey → `PUT` atomic; 409 → read existing; member `PUT`s idempotent |
| Dictionary version strictly-increase | read chat doc → check version → `PUT` with `_rev`; conflict → re-read + retry |
| Message insert + chat.lastMessage bump | two writes (message first, then chat RMW); log on chat failure — soft-delete already repairs lastMessage |
| Friend accept / remove (two user arrays) | RMW both user docs with `_rev`, retry on conflict — small non-atomic window (documented risk) |
| `arrayUnion`/`arrayRemove` (friends, deletedFor) | read-modify-write with `_rev` |
| serverTimestamp | `new Date().toISOString()` written by the server (single instance — safe) |
| Message pagination | keyset on `["chatId","isDeleted","createdAt","_id"]` via Mango `startkey`/`endkey` + `startkey_docid`/`endkey_docid` (desc, tiebreak `_id`); opaque `nextCursor` = oldest message id unchanged; fallback `skip`/`bookmark` if needed |
| Unread count | two minimal Mango queries (`fields:["_id"]`) minus own messages; `_count` reduce view if slow |
| `recursiveDelete` reset in smoke tests | `db/couch-util.ts` `resetCouch()`: `_all_docs` → `_bulk_docs` with `_deleted` per DB |

---

## Phase 1 — Scaffold
- [ ] Add `COUCHDB_URL` to `.env` (local value:
      `http://admin:yourpassword@localhost:5984`) and `.env.example`
      (placeholder password + comment pointing at the Docker container).
- [ ] `npm i nano @types/nano`
- [ ] Create `db/couch.ts` — lazy `nano` client (mirror `db/firestore.ts`):
      reads `COUCHDB_URL`, exports `couch()`, `initCouch()` that creates the
      7 DBs (ignore 412 already-exists) and the Mango indexes above.
- [ ] Create `db/couch-util.ts` — `resetCouch()` (bulk-delete all docs in each
      DB) + any shared helpers.
- [ ] Verify: `curl -u admin:yourpassword http://localhost:5984/_all_dbs`
      returns the 7 DBs after a manual `initCouch()` run.
- [ ] (Optional) `docker-compose.yml` for reproducibility — couchdb:3,
      port 5984, `COUCHDB_USER`/`COUCHDB_PASSWORD` env, named volume. Do NOT
      touch the running container.

## Phase 2 — Users store
- [ ] Rewrite `db/users.store.ts` to CouchDB (same exported functions/types:
      `getUserByClerkId`, `getOrCreateUserByClerkId`, `updateUserProfile`,
      `registerPushToken`, `registerEncPublicKey`, `getUsersByClerkIds`
      (use `db.fetch({ keys })`), `getPushTokens`, `getUserByUsername`,
      `searchUsers`).
- [ ] Username uniqueness via `chat_usernames` doc-id claims + 409 conflicts
      (candidate suffix loop `base`, `base1`, …).
- [ ] RMW with `_rev` for profile updates / token / enc key registration.
- [ ] Rewrite `scripts/smoke-users.ts`: `resetCouch()` instead of
      `recursiveDelete`; asserts unchanged.
- [ ] Verify: `npx tsx scripts/smoke-users.ts` passes.

## Phase 3 — Chats / DMs store
- [ ] Rewrite `db/chats.store.ts` (same exported functions/types incl.
      `ChatView`, `toChatView`, permission helpers `isUserInChat` /
      `isOwner` / `isAdmin` / `canSendMessage` as pure functions).
- [ ] `chat_chats` + `chat_members` DBs; chat list = Mango `userId` query +
      N+1 chat reads (same as today).
- [ ] `getOrCreateDM` atomic via dmKey-as-`_id` (409 → read); idempotent
      member `PUT`s.
- [ ] RMW for read-state, rename, access, send-policy; `deleteChat` bulk-
      deletes member docs + chat doc.
- [ ] Unread count via the minimal-fields Mango count approach.
- [ ] Rewrite `scripts/smoke-chats.ts` to CouchDB reset + same asserts.
- [ ] Verify: `npx tsx scripts/smoke-chats.ts` passes.

## Phase 4 — Messages store
- [ ] Rewrite `db/messages.store.ts` (same exported functions/types incl.
      `MessageView`, `CreateMessageInput`).
- [ ] Keyset cursor pagination in `getMessages` (3+ pages, chronological
      output, `hasMore`, `nextCursor` = oldest message id).
- [ ] Encryption round-trip via `utils/ecryptHelper.ts` untouched; ciphertext
      on disk, decrypted on read.
- [ ] Media query (`getMediaMessages`), edit/delete/soft-delete (RMW +
      lastMessage repair on soft delete).
- [ ] Rewrite `scripts/smoke-messages.ts` to CouchDB reset + same asserts.
- [ ] Verify: `npx tsx scripts/smoke-messages.ts` passes.

## Phase 5 — Requests store
- [ ] Rewrite `db/requests.store.ts` (same exported functions/types incl.
      `RequestError`, friend + join request views).
- [ ] Friend flows: doc-id pair keys, `_rev` RMW for accept/decline/cancel/
      remove (two-user RMW with conflict retry on accept/remove).
- [ ] Join flows: `chatId_userId` doc id; admin-only respond; accept adds
      member doc.
- [ ] Rewrite `scripts/smoke-requests.ts` to CouchDB reset + same asserts.
- [ ] Verify: `npx tsx scripts/smoke-requests.ts` passes.

## Phase 6 — Dictionary store
- [ ] Rewrite `db/dictionary.store.ts` (same exported functions/types).
- [ ] Strictly-increasing version via `_rev` optimistic concurrency + retry
      loop (read chat doc, validate payload, check version, PUT, retry on
      conflict).
- [ ] Rewrite `scripts/smoke-dictionary.ts` to CouchDB reset + same asserts.
- [ ] Verify: `npx tsx scripts/smoke-dictionary.ts` passes.

## Phase 7 — Boot + cleanup
- [ ] `server.ts`: replace Firestore boot with `initCouch()` + log CouchDB
      mode; keep push untouched.
- [ ] Delete `db/firestore.ts`.
- [ ] Delete `schema/` (all Mongoose schemas) and remove the mongoose import
      in `types/index.ts` (drop `Types.ObjectId` usage).
- [ ] `npm uninstall mongoose`; remove `MONGODB_URI` from `.env` /
      `.env.example`.
- [ ] Delete `firebase.json`, `firestore.rules`, `firestore.indexes.json`,
      `FIREBASE_MIGRATION.md`.
- [ ] Delete `scripts/cleanup-live-test-data.ts`,
      `scripts/verify-live-clean.ts` (target the live Firestore).
- [ ] Keep `FIREBASE_PROJECT_ID`/`FIREBASE_CLIENT_EMAIL`/`FIREBASE_PRIVATE_KEY`
      in `.env` — still used by FCM push.
- [ ] Create `COUCHDB_MIGRATION.md` recording this mapping (mirror
      `FIREBASE_MIGRATION.md`).

## Phase 8 — Verify
- [ ] `npx tsc --noEmit` → 0 errors.
- [ ] Full smoke suite green against local CouchDB:
      `npx tsx scripts/smoke-users.ts` + `smoke-chats.ts` +
      `smoke-messages.ts` + `smoke-requests.ts` + `smoke-dictionary.ts`.
- [ ] `npm run dev` boots with only CouchDB; confirm log line + no Firestore
      refs.
- [ ] Quick WS/HTTP round-trip: send a message → confirm doc in `chat_messages`
      + `chat_chats.lastMessage` bumped; read-state/unread reflects it.

## Risks
- No multi-doc atomicity for friend-accept and message+lastMessage bumps —
  minor inconsistency windows, acceptable for a local MVP; retries + repair
  mitigate.
- Mango keyset pagination nuances — smoke-messages explicitly tests 3+ pages;
  fall back to `skip`/`bookmark` if needed.
- Username-claim-then-user-write and chat-then-members are two-step writes;
  orphan cleanup handled in the stores.
