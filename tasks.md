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
| `chat_friendrequests` | sorted `a_b` | from, to, status, message, createdAt, updatedAt, respondedAt |
| `chat_chatrequests` | `chatId_userId` | chatId, userId, status, createdAt, updatedAt |

Mango indexes (created idempotently in `initCouch()`):
- `chat_users`: `username` (prefix search)
- `chat_chats`: `name`, `access`
- `chat_messages`: `["chatId","isDeleted","createdAt","_id"]`,
  `["chatId","contentType","createdAt"]`
- `chat_members`: `userId`
- `chat_friendrequests`: `["to","status"]`, `["from","status"]`
- `chat_chatrequests`: `["chatId","status","createdAt"]`

Note: CouchDB database names must be lowercase (a-z, 0-9, `_$()+-/`),
so the request DBs are `chat_friendrequests` / `chat_chatrequests` (the
original `chat_friendRequests` / `chat_chatRequests` are rejected with
`illegal_database_name`).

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
- [x] Add `COUCHDB_URL` to `.env` (local value:
      `http://admin:yourpassword@localhost:5984`) and `.env.example`
      (placeholder password + comment pointing at the Docker container).
- [x] `npm i nano @types/nano` (nano 11 ships its own types; `@types/nano`
      is a stale stub — keep the runtime package only).
- [x] Create `db/couch.ts` — lazy `nano` client (mirror `db/firestore.ts`):
      reads `COUCHDB_URL`, exports `couch()`, `initCouch()` that creates the
      7 DBs (ignore 412 already-exists) and the Mango indexes above.
- [x] Create `db/couch-util.ts` — `resetCouch()` (bulk-delete all docs in each
      DB, preserving `_design/` index docs) + any shared helpers.
- [x] Verify: `curl -u admin:yourpassword http://localhost:5984/_all_dbs`
      returns the 7 DBs after a manual `initCouch()` run (ran twice —
      idempotent; all Mango indexes listed via `GET /<db>/_index`).
- [x] (Optional) `docker-compose.yml` for reproducibility — couchdb:3,
      port 5984, `COUCHDB_USER`/`COUCHDB_PASSWORD` env, named volume. Do NOT
      touch the running container (the existing `interesting_mendeleev`
      container was started and left running; compose file is for fresh
      setups only).

## Phase 2 — Users store
- [x] Rewrite `db/users.store.ts` to CouchDB (same exported functions/types:
      `getUserByClerkId`, `getOrCreateUserByClerkId`, `updateUserProfile`,
      `registerPushToken`, `registerEncPublicKey`, `getUsersByClerkIds`
      (use `db.fetch({ keys })`), `getPushTokens`, `getUserByUsername`,
      `searchUsers`). Interface renamed `FirestoreUser` → `CouchUser` (used
      only inside the file); dates stored as ISO strings, returned as `Date`.
- [x] Username uniqueness via `chat_usernames` doc-id claims + 409 conflicts
      (candidate suffix loop `base`, `base1`, …); orphaned claims cleaned up
      on a concurrent-create race.
- [x] RMW with `_rev` (3-attempt retry loop) for profile updates / token /
      enc key registration.
- [x] Rewrite `scripts/smoke-users.ts`: `resetCouch()` instead of
      `recursiveDelete`; asserts unchanged (username-claim checks now read
      `chat_usernames` docs directly).
- [x] Verify: `npx tsx scripts/smoke-users.ts` passes (ran twice — 11/11).

## Phase 3 — Chats / DMs store
- [x] Rewrite `db/chats.store.ts` (same exported functions/types incl.
      `ChatView`, `toChatView`, permission helpers `isUserInChat` /
      `isOwner` / `isAdmin` / `canSendMessage` as pure functions).
- [x] `chat_chats` + `chat_members` DBs; chat list = Mango `userId` query +
      N+1 chat reads (same as today); a chat's members = `_all_docs` range
      scan on the `chatId:` doc-id prefix (member doc id = `chatId:userId`).
- [x] `getOrCreateDM` atomic via dmKey-as-`_id` (409 → read); idempotent
      member `PUT`s.
- [x] RMW for read-state, rename, access, send-policy; `deleteChat` bulk-
      deletes member docs + chat doc.
- [x] Unread count via the minimal-fields (`fields:["_id"]`) Mango approach
      on `chat_messages` (`by-chat-created` index), minus own messages.
- [x] Rewrite `scripts/smoke-chats.ts` to CouchDB reset + same asserts.
- [x] Verify: `npx tsx scripts/smoke-chats.ts` passes (ran twice — 20/20).

## Phase 4 — Messages store
- [x] Rewrite `db/messages.store.ts` (same exported functions/types incl.
      `MessageView`, `CreateMessageInput`).
- [x] Keyset cursor pagination in `getMessages` (compound `$or` bound:
      createdAt < cursor OR same createdAt AND _id < cursor; chronological
      output, `hasMore`, `nextCursor` = oldest SHOWN message id — the hasMore
      sentinel is excluded so no message is skipped between pages).
- [x] Encryption round-trip via `utils/ecryptHelper.ts` untouched; ciphertext
      on disk, decrypted on read.
- [x] Media query (`getMediaMessages` via `by-chat-time` index + client-side
      contentType filter — Mango can't sort when `$in` sits between equality
      and sort fields), edit/delete/soft-delete (RMW + lastMessage repair on
      soft delete).
- [x] Rewrite `scripts/smoke-messages.ts` to CouchDB reset + same asserts.
- [x] Verify: `npx tsx scripts/smoke-messages.ts` passes (ran twice — 25/25).

## Phase 5 — Requests store
- [x] Rewrite `db/requests.store.ts` (same exported functions/types incl.
      `RequestError`, friend + join request views).
- [x] Friend flows: doc-id pair keys (`chat_friendrequests`), `_rev` RMW for
      accept/decline/cancel/remove (two-user RMW with conflict retry on
      accept/remove; `sendFriendRequest` overwrites reusable declined/
      cancelled docs in a retry loop).
- [x] Join flows: `chatId_userId` doc id (`chat_chatrequests`); admin-only
      respond; accept adds member doc via `addMember`.
- [x] Rewrite `scripts/smoke-requests.ts` to CouchDB reset + same asserts.
- [x] Verify: `npx tsx scripts/smoke-requests.ts` passes (ran twice — 28/28).
      Note: pending-list queries use `by-to-status`/`by-from-status` indexes
      and sort newest-first in JS (the indexes carry no createdAt).

## Phase 6 — Dictionary store
- [x] Rewrite `db/dictionary.store.ts` (same exported functions/types).
- [x] Strictly-increasing version via `_rev` optimistic concurrency + retry
      loop (read chat doc, validate payload, check version, PUT, retry on
      conflict) — the version check and write happen in one PUT, so
      concurrent saves can't clobber each other.
- [x] Rewrite `scripts/smoke-dictionary.ts` to CouchDB reset + same asserts.
- [x] Verify: `npx tsx scripts/smoke-dictionary.ts` passes (ran twice — 17/17).

## Phase 7 — Boot + cleanup
- [x] `server.ts`: replace Firestore boot with `initCouch()` + log CouchDB
      mode (URL redacted); keep push untouched.
- [x] Delete `db/firestore.ts`.
- [x] Delete `schema/` (all Mongoose schemas) and remove the mongoose import
      in `types/index.ts` (drop `Types.ObjectId` usage). ✅ done as part of
      the Firestore cutover cleanup (2026-08-16) — `types/index.ts` now uses
      plain `string` IDs.
- [x] `npm uninstall mongoose`; remove `MONGODB_URI` from `.env` /
      `.env.example`. ✅ done (2026-08-16).
- [x] Delete `firebase.json`, `firestore.rules`, `firestore.indexes.json`,
      `FIREBASE_MIGRATION.md` (superseded by `COUCHDB_MIGRATION.md`).
- [x] Delete `scripts/cleanup-live-test-data.ts`,
      `scripts/verify-live-clean.ts` (targeted the live Firestore).
- [x] Keep `FIREBASE_PROJECT_ID`/`FIREBASE_CLIENT_EMAIL`/`FIREBASE_PRIVATE_KEY`
      in `.env` — still used by FCM push.
- [x] Create `COUCHDB_MIGRATION.md` recording this mapping (mirrors the old
      `FIREBASE_MIGRATION.md`).

## Phase 8 — Verify
- [x] `npx tsc --noEmit` → 0 errors.
- [x] Full smoke suite green against local CouchDB:
      `npx tsx scripts/smoke-users.ts` + `smoke-chats.ts` +
      `smoke-messages.ts` + `smoke-requests.ts` + `smoke-dictionary.ts`
      (all 5 pass, 101 checks total).
- [x] `npm run dev` boots with only CouchDB; confirm log line + no Firestore
      refs (boot log shows `CouchDB: ready`; stale `dist/` + firestore
      artifacts removed).
- [x] Quick HTTP round-trip: server serves `/` + `/api/` while booted on
      CouchDB (auth-gated routes verified by the smoke suite at store level;
      a full WS/HTTP E2E needs Clerk test sessions via `scripts/e2e-http.ts`).

## Risks
- No multi-doc atomicity for friend-accept and message+lastMessage bumps —
  minor inconsistency windows, acceptable for a local MVP; retries + repair
  mitigate.
- Mango keyset pagination nuances — smoke-messages explicitly tests 3+ pages;
  fall back to `skip`/`bookmark` if needed.
- Username-claim-then-user-write and chat-then-members are two-step writes;
  orphan cleanup handled in the stores.
