# CouchDB Migration — Firestore → CouchDB (local)

Status: **complete** (2026-08-16) — CouchDB is the sole datastore; `server.ts`
boots `initCouch()` (creates the 7 entity DBs + Mango indexes idempotently)
and exits if `COUCHDB_URL` is missing. `firebase-admin` remains **only** for
FCM push (`services/push.service.ts`); Firestore is gone.

Replaces Cloud Firestore (which had replaced MongoDB/Mongoose) with a local
CouchDB via the `nano` SDK. The client contract (REST + WS JSON) is
byte-for-byte identical — only persistence changed.

## Scope

| Stays | Changes |
|---|---|
| Fastify server + all REST routes | `db/*.store.ts` → CouchDB reads/writes |
| WebSocket realtime layer (`plugins/websocket.ts`) | — |
| Clerk auth + JWT verification | — |
| Cloudinary media uploads | — |
| FCM push (firebase-admin, `services/push.service.ts`) | — |
| **Client contract (REST + WS JSON)** | — |

## Decisions (confirmed)

- **Local CouchDB via Docker** — dev container on `localhost:5984`
  (`COUCHDB_URL=http://admin:yourpassword@localhost:5984`); `docker-compose.yml`
  in `backend/` reproduces it (`couchdb:3`, named volume).
- **Fresh start** — no migration of existing local data; smoke scripts rebuild it.
- **Mango indexes**, not views — created idempotently in `initCouch()`.

## Document model — 7 DBs, one per entity

| CouchDB DB | `_id` | Body highlights |
|---|---|---|
| `chat_users` | Clerk ID | userId, email, username, profileImageUrl, friends[], deviceToken, encPublicKey(+Version), createdAt/updatedAt (ISO) |
| `chat_usernames` | username | `{ userId }` — uniqueness by doc-id (PUT → 409 = taken) |
| `chat_chats` | chatId (uuid) or dmKey | name, access, createdBy, inviteCode, dmKey, canSendMessages, lastMessage, lastMessageAt, createdAt/updatedAt, dictionary, dictionaryWraps |
| `chat_members` | `chatId:userId` | chatId, userId, role, mutedUntil, lastReadMessage, lastReadAt, joinedAt |
| `chat_messages` | `crypto.randomUUID()` | chatId, authorId, content, iv, authTag, encryptionVersion, contentType, event, replyTo, isEdited/editedAt, isDeleted/deletedAt, deletedFor[], fileName, mimeType, fileSize, cloudinaryPublicId, caption, createdAt (ISO) |
| `chat_friendrequests` | sorted `a_b` | from, to, status, message, createdAt, updatedAt, respondedAt |
| `chat_chatrequests` | `chatId_userId` | chatId, userId, status, createdAt, updatedAt |

CouchDB database names must be lowercase (a-z, 0-9, `_$()+-/`), so the
request DBs are `chat_friendrequests` / `chat_chatrequests` (the original
`chat_friendRequests` / `chat_chatRequests` are rejected with
`illegal_database_name`).

Mango indexes (created idempotently in `initCouch()`):
- `chat_users`: `username` (prefix search)
- `chat_chats`: `name`, `access`
- `chat_messages`: `["chatId","isDeleted","createdAt","_id"]`,
  `["chatId","createdAt"]` (media list), `["chatId","contentType","createdAt"]`
- `chat_members`: `userId`
- `chat_friendrequests`: `["to","status"]`, `["from","status"]`
- `chat_chatrequests`: `["chatId","status","createdAt"]`

## Firestore transaction → CouchDB replacement map

| Firestore atomic op | CouchDB approach |
|---|---|
| Username claim (create/rename) | `_id` = username; `PUT` → **409 conflict** = taken → next candidate / error |
| `getOrCreateDM` | `_id` = dmKey → `PUT` atomic; 409 → read existing; member `PUT`s idempotent |
| Dictionary version strictly-increase | read chat doc → check version → `PUT` with `_rev`; conflict → re-read + retry (check + write in one PUT) |
| Message insert + chat.lastMessage bump | two writes (message first, then chat RMW); chat bump is best-effort — soft-delete repairs lastMessage |
| Friend accept / remove (two user arrays) | RMW both user docs with `_rev`, retry on conflict — small non-atomic window (documented risk) |
| `arrayUnion`/`arrayRemove` (friends, deletedFor) | read-modify-write with `_rev` |
| serverTimestamp | `new Date().toISOString()` written by the server (single instance — safe) |
| Message pagination | keyset on `["chatId","isDeleted","createdAt","_id"]` via Mango `sort` + a compound `$or` bound (createdAt < cursor OR same createdAt AND `_id` < cursor); opaque `nextCursor` = oldest **shown** message id (the hasMore sentinel is excluded so no message is skipped); ISO-date `before` supported for backward compatibility; unknown cursors fall back to the newest page |
| Unread count | two minimal Mango queries (`fields:["_id"]`) minus own messages |
| `recursiveDelete` reset in smoke tests | `db/couch-util.ts` `resetCouch()`: `_all_docs` → `_bulk_docs` with `_deleted` per DB, preserving `_design/` docs |

## Query/consistency notes

- **Unique keys** (username, dmKey, invite code) are enforced via ID-collections
  + `_id` doc claims — never by unique indexes.
- **Multi-document writes** are sequential RMWs with `_rev` + conflict retry
  (friend accept, DM create, message + lastMessage bump) — not atomic across
  docs. Retries + the soft-delete repair mitigate the small inconsistency
  windows; acceptable for a local MVP.
- **Chat list is N+1** (Mango `userId` query on `chat_members` + 1 chat read
  per chat). A chat's members = `_all_docs` range scan on the `chatId:`
  doc-id prefix. Denormalize chat previews into membership docs only if hot.
- **No substring search** — username/chat-name lookups are prefix or exact
  match (same downgrade as Firestore). Add Meilisearch/Algolia later if fuzzy
  discovery matters.
- Mango **cannot sort by a field after a range operator** (e.g. `contentType
  $in` before `createdAt`), so the media list queries `["chatId","createdAt"]`
  and filters content types client-side.

## Phases (all done)

1. **Scaffold** — `db/couch.ts` (lazy nano client, `initCouch()`: 7 DBs +
   Mango indexes), `db/couch-util.ts` (`resetCouch()`), `COUCHDB_URL` env,
   `docker-compose.yml`.
2. **Users** — `db/users.store.ts` to CouchDB; username claims via doc-id
   PUTs; `_rev` RMW for profile/token/key updates. `smoke-users` green.
3. **Chats / DMs** — `db/chats.store.ts`; dmKey-as-`_id` get-or-create;
   Mango `by-userId` chat list; `_all_docs` member range scans. `smoke-chats`
   green.
4. **Messages** — `db/messages.store.ts`; keyset pagination, encryption
   round-trip, media query, edit/soft/hard delete. `smoke-messages` green.
5. **Requests** — `db/requests.store.ts`; friend + join flows with `_rev`
   RMW. `smoke-requests` green.
6. **Dictionary** — `db/dictionary.store.ts`; version-gated saves via chat-doc
   RMW. `smoke-dictionary` green.
7. **Boot + cleanup** — `server.ts` boots `initCouch()`; `db/firestore.ts`,
   `firebase.json`, `firestore.rules`, `firestore.indexes.json`, the live-
   Firestore cleanup scripts, and `FIREBASE_MIGRATION.md` deleted. Firebase
   env vars kept (push only).
8. **Verify** — `tsc --noEmit` 0 errors; full smoke suite green; `npm run
   dev` boots on CouchDB only.

## Env

| Var | Dev | Prod |
|---|---|---|
| `COUCHDB_URL` | `http://admin:yourpassword@localhost:5984` | a reachable CouchDB URL |
| `FIREBASE_PROJECT_ID` / `FIREBASE_CLIENT_EMAIL` / `FIREBASE_PRIVATE_KEY` | unset (push off) | set (FCM push only) |
| `REDIS_URL` | `redis://localhost:6379` (optional — unset = caching disabled) | a reachable Redis URL (optional) |

## Redis cache (Phase 11)

An optional read-through Redis cache sits in front of CouchDB (see
`backend/tasks.md` Phase 11 and `db/cache.ts`). Redis is **not** a datastore —
CouchDB remains the sole source of truth; the cache holds only:
- user **public profiles** (`{userId, username, profileImageUrl}`, TTL 5 min)
- **chat views** (`ChatView` — dictionary/dictionaryWraps never cached, TTL 2 min)
- **unread counts** (TTL 30 s)

Explicit invalidation is wired into every mutation (membership, chat patch,
message create/delete, read cursors, dictionary save) and TTLs are the safety
net. Every cache op is guarded — if Redis is down or `REDIS_URL` unset, the
app behaves exactly as before (boot never fails, no request errors).

One-liner for the already-running local setup:

    docker run -d --name chat-redis -p 6379:6379 redis:7

Verify with `scripts/smoke-cache.ts` (throws-away CouchDB only):

    REDIS_URL=redis://localhost:6379 \
    COUCHDB_URL=http://admin:yourpassword@localhost:5984 \
    npx tsx scripts/smoke-cache.ts

## Risks

- **No multi-doc atomicity** for friend-accept and message+lastMessage bumps —
  minor inconsistency windows, acceptable for a local MVP; retries + repair
  mitigate.
- Mango keyset pagination nuances — `smoke-messages` explicitly tests 3+ pages
  with a shared-timestamp edge case; fall back to `skip`/`bookmark` if needed.
- Username-claim-then-user-write and chat-then-members are two-step writes;
  orphan cleanup handled in the stores.
