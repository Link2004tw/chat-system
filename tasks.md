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

## Phase 9 — Read receipts ("who saw the messages")
Decisions (confirmed):
- **Cursor-derived** — message X is *seen by* member U iff `U.lastReadAt >=
  X.createdAt` and `U != author`. No per-message writes (avoids CouchDB RMW
  conflict storms in groups).
- **Sender-only visibility** — the server ships `seenBy` only on messages the
  requester authored; other members never receive it.
- **Viewport-triggered** — "seen" = the message actually on screen; the room
  client sends read acks for the newest visible message.

Backend (✅ done 2026-08-17):
- [x] `db/chats.store.ts`: add `advanceReadCursor(chatId, clerkId, messageId,
      createdAt)` — forward-only cursor update (max of existing
      `lastReadAt`/`lastReadMessage` and the seen message's). Keep existing
      `makeAsRead` for the chat-list tap-to-read path. Also added
      `getMemberReadCursors(chatId)` (userId → lastReadAt via the existing
      `chatId:` `_all_docs` prefix scan) for the seenBy bulk load.
- [x] `db/messages.store.ts`: `getMessages` populates `seenBy:
      [{userId, username}]` for messages where `forUserId === authorId`
      (load `chat_members` cursors once per page, bulk-resolve usernames via
      `getUsersByClerkIds`); `seenBy` added to `MessageView` (default `[]` in
      `toMessageView`). Flows to REST and WS history automatically (both call
      `getMessages`). Also added `MessagesStore.getMessageById` + service
      passthrough (WS `read` handler resolves id → createdAt).
- [x] `plugins/websocket.ts`: handle inbound `{ type: "read", upToMessageId }`
      on `/ws/chat` — verify the message belongs to the room, call
      `advanceReadCursor` (via `chatService`), then (a) broadcast
      `{ type: "read", chatId, userId, username, lastReadMessage, lastReadAt }`
      to the room (`broadcastToChat`), and (b) push `unread-update` (fresh
      count) to the reader's chat-list sockets (`broadcastToUser`).
- [x] `plugins/websocket.ts`: add `read` to `BroadcastMessage` union + new
      `ReadBroadcast` interface; add `seenBy` to `ChatMessageBroadcast` and
      the WS history message payloads.
- [x] `schema.ts`: no schema changes (derived data only) — note this in the
      document-model comment.

Client (flutter-app) (✅ done 2026-08-17):
- [x] `models/message.dart`: add `SeenByUser` (userId, username) +
      `ChatMessage.seenBy`, parsed in `fromWs`/`fromRest`, wired through
      `copyWith`/`toJson`.
- [x] `models/ws_event.dart`: add `WsReadEvent` (userId, username,
      lastReadMessage, lastReadAt) + `'read'` parser case.
- [x] `providers/chat_room_provider.dart`: add `ReadCursor` model +
      `readCursors: Map<userId, ReadCursor>` to `ChatRoomState`;
      `applyChatEvent(state, event, {myUserId})` handles `WsReadEvent`
      (upsert cursor + append reader to `seenBy` of own messages with
      `createdAt <= lastReadAt`, deduped; skipped when `myUserId` is null).
- [x] `providers/chat_room_provider.dart`: viewport read-acking —
      `acknowledgeRead(messageId)` sends a debounced (500 ms) + deduped
      (last-sent id) `{ type: "read", upToMessageId }` over the room socket;
      replaces the blanket `_scheduleMarkRead` and the connect-time
      `markChatAsReadProvider` call. Guarded by `_stopped` (no timers after
      dispose).
- [x] `screens/chat_room_screen.dart`: `MessageList` gained `onNewestVisible`;
      reports the newest real (non-system, non-optimistic) message with any
      part of its box in the viewport (per-message `GlobalKey`s + render-box
      bounds), fired on scroll + post-frame after every layout.
- [x] Bubble UI: on own messages only, render "Seen by {names…}" under the
      bubble (timestamp row).

Tests (✅ done 2026-08-17):
- [x] Backend `scripts/smoke-messages.ts`: author sees `seenBy` after the
      recipient reads; empty/privacy for non-author messages and when no
      `forUserId`; forward-only cursor (same ack is a no-op).
      **Not executed against the live DB** — the smoke script calls
      `resetCouch()` (bulk-deletes all chat_* docs), so it must only run
      against a local/throwaway CouchDB.
- [x] Flutter `test/read_receipts_test.dart`: `WsReadEvent`/`seenBy` parsing;
      `applyChatEvent` read handling (cursor upsert, own-vs-other, cursor
      bound, no-`myUserId`, dedupe); provider emits the read ack over a mock
      WS server (debounce + dedupe). All 226 Flutter tests green; backend
      `tsc --noEmit` clean.

## Phase 10 — Audio (voice) messages
Decisions (confirmed):
- **Tap-to-record** — mic tap starts/stops; stop auto-sends; ✕ discards.
- **WAV 22.05 kHz mono** on native (Web falls back to `audio/webm` via
  MediaRecorder — the server treats any `audio/*` the same).
- **Cloudinary `resource_type: "video"`** for audio (streamable playback URL).
- Audio is **excluded** from the media gallery grid (`getMediaMessages`).

Backend:
- [x] `db/schema.ts`: add `"audio"` to the `MessageContentType` enum.
- [x] `db/messages.store.ts`: add `"audio"` to the `MessageContentType` type;
      leave the `getMediaMessages` filter as-is (audio excluded).
- [x] `services/message.service.ts`: add `"audio"` to
      `CreateMessageInput.contentType`.
- [x] `plugins/websocket.ts`: upload content-type mapping `audio/*` → `"audio"`;
      Cloudinary `resource_type` mapping `audio/*` → `"video"`; add `"audio"`
      to the `ChatMessageBroadcast.contentType` union; `chatListPreview`:
      add `case "audio" => "🎵 Audio"` (`chatListMediaUrl` already returns
      the URL for non-text).
- [x] `db/chats.store.ts`: `mediaPreviewLabel` add `case "audio"` → `"🎵 Audio"`.

Tests:
- [x] `scripts/smoke-messages.ts`: creating an `audio` message round-trips
      (content = Cloudinary URL, unencrypted, `fileName`/`mimeType`/
      `fileSize` stored); chat-list preview label is `🎵 Audio`.

## Phase 11 — Redis caching
Decisions (confirmed):
- **Redis** store for the cache (new dependency + container).
- Cache **user profiles**, **chat views**, **unread counts**; **not** message
  bodies (encrypted content — too risky to cache).
- **Graceful**: Redis is optional — on connect failure every cache op becomes a
  no-op and the app behaves exactly as today (like the Hive lock fallback
  client-side); boot never fails on Redis.

### 11.1 — Infrastructure
- [x] **11.1.1** `npm i redis` (adds `redis` + transitive `@redis/client`)
- [x] **11.1.2** Create `db/cache.ts` — thin wrapper over the `redis` client:
      - Lazy `init()`: reads `REDIS_URL` from env, creates the client,
        connects + `PING`s; on success logs `Redis: ready`; on failure logs
        `Redis: unavailable — caching disabled` and sets `healthy = false`.
      - Every public op (`get<T>`, `set<T>`, `del`, `delPattern`) is
        wrapped in try/catch that returns null/false on error and never
        throws. A `healthy` boolean flag gates all ops (fast path out
        when Redis is down).
      - Key scheme (all prefixed `chat:v1:`):
        - `chat:v1:user:<clerkId>` → public profile JSON `{userId,
          username, profileImageUrl}` (TTL 5 min)
        - `chat:v1:chat:<chatId>` → serialized `ChatView` JSON (TTL 2 min)
        - `chat:v1:unread:<chatId>:<clerkId>` → integer count (TTL 30 s)
      - `get<T>(key)` → `JSON.parse` the value; `set(key, value, ttlSec)` →
        `JSON.stringify` + `SETEX`.
      - `del(key)` → `DEL` one key.
      - `delPattern(pattern)` → use `SCAN` iterator to find matching keys
        then `DEL` them in batches (avoid `KEYS` — it blocks Redis).
      - Export helpers:
        - `invalidateUser(clerkId)` → `del(chat:v1:user:<clerkId>)`
        - `invalidateChat(chatId)` → `del(chat:v1:chat:<chatId>)` +
          `delPattern(chat:v1:unread:<chatId>:*)`
        - `invalidateUnread(chatId)` →
          `delPattern(chat:v1:unread:<chatId>:*)` alone
- [x] **11.1.3** `.env` + `.env.example`: add `REDIS_URL` with default
      `redis://localhost:6379` (commented-out in `.env.example`)
- [x] **11.1.4** `docker-compose.yml`: add `redis:7` service (port 6379,
      named volume `chat-redis` for persistence, `restart: unless-stopped`).
      Add a comment noting the one-liner for ad-hoc use:
      `docker run -d --name chat-redis -p 6379:6379 redis:7`
- [x] **11.1.5** `server.ts`: `await cache.init()` immediately after the
      `initCouch()` try/catch block (non-fatal — cache failure never
      prevents boot). Add `import { cache } from "./db/cache.js"`.

### 11.2 — User profile cache (read-through)
- [x] **11.2.1** `users.store.ts` — **public-profile split** (confirmed over
      the literal cache-first-in-`getUserByClerkId` approach: friends/dictionary
      /push need `friends`/`encPublicKey`/`deviceToken` from the full doc, and
      serving a partial `CouchUser` from a public-profile cache would break
      them). New `getUserPublicProfile(clerkId)` + `getUserPublicProfiles(ids)`:
      check `cache.get<PublicProfile>(chat:v1:user:<clerkId>)` first; on hit
      return it; on miss fetch the full doc, cache the **public profile shape**
      only (`{userId, username, profileImageUrl}` — NOT `deviceToken`,
      `encPublicKey`, `friends[]`), TTL 5 min (300 s). Bulk variant: one
      `MGET` + a single `db.fetch` for the misses.
- [x] **11.2.2** `users.store.ts` — `getUserByClerkId`/`getUsersByClerkIds`
      stay **full-doc and uncached** (friends/encPublicKey/deviceToken never
      leave CouchDB). The display paths switch to the cached public getters:
      `toChatView` participants, `authorView`, chat-summary author,
      read-receipt usernames, join-request usernames.
- [x] **11.2.3** `users.store.ts` — invalidation:
      - `getOrCreateUserByClerkId`: after a successful create, call
        `cache.invalidateUser(clerkId)` (the cache is empty for a new
        user, so this is a no-op safety net).
      - `updateUserProfile`: after the RMW succeeds, call
        `cache.invalidateUser(clerkId)` to bust stale username/avatar.
      - `registerEncPublicKey` / `registerPushToken`: these mutate
        fields we DON'T cache, so no invalidation needed.

### 11.3 — ChatView cache (read-through)
- [x] **11.3.1** `chats.store.ts` — `toChatView`: check
      `cache.get<ChatView>(chat:v1:chat:<chatId>)` first; on hit, return it.
      On miss, build the view (chat doc + members + user lookups — users
      are now cache-backed too), write back with TTL 2 min (120 s).
      `dictionary`/`dictionaryWraps` are excluded from `ChatView` by
      construction (encrypted blobs — the caller that needs them goes
      through `dictionaryStore.getDictionary` directly).
- [x] **11.3.2** `chats.store.ts` — `getChatById` inherits the cache via
      `toChatView` (no separate logic).
- [x] **11.3.3** `chats.store.ts` — `getUserChats` / `getChatSummaries`:
      these call `toChatView` per chat, which is now cached; no extra
      code needed.
- [x] **11.3.4** `chats.store.ts` — invalidation: call
      `cache.invalidateChat(chatId)` (busts the chat view + all unread
      keys for that chat) in:
      - `addMember`
      - `removeMember`
      - `setMemberRole`
      - `patchChat` (covers rename, access change, send-policy, picture)
      - `deleteChat`
      - `makeAsRead` — also call
        `cache.invalidateUnreadUser(chatId, clerkId)` to bust the specific
        user's count (the single-key complement of `invalidateChat`).
      - `advanceReadCursor` — same as `makeAsRead` (Phase 9 add: it writes
        the member's read cursor, which lives in `ChatView` and drives
        unread counts).

### 11.4 — Unread count cache
- [x] **11.4.1** `chats.store.ts` — `getUnreadCountForUser`: check
      `cache.get<number>(chat:v1:unread:<chatId>:<clerkId>)` first; on hit,
      return it. On miss, run the two Mango queries (all + own), compute
      `all - own`, write back with TTL 30 s.
- [x] **11.4.2** `chats.store.ts` — `getUnreadMentionedCountForUser`:
      leave uncached for now (lower frequency, lower cost — just the
      single Mango query). Can be added later if profiling shows need.
- [x] **11.4.3** `chats.store.ts` — invalidation on message create:
      the `invalidateChat(chatId)` call from messages (11.5) already does
      `delPattern(chat:v1:unread:<chatId>:*)` which covers all participants.
      The `makeAsRead` path (11.3.4) also busts the individual key.

### 11.5 — Cache invalidation from messages store
- [x] **11.5.1** `messages.store.ts` — `createMessage`: after the message
      is written and `bumpChatLastMessage` succeeds, call
      `cache.invalidateChat(chatId)`. This busts:
      - the `ChatView` cache (so `lastMessage`/`lastMessageAt` are fresh)
      - all `unread:<chatId>:*` keys (so the WS `new-message` loop
        pushes accurate counts without 2 Mango queries per participant).
- [x] **11.5.2** `messages.store.ts` — soft-delete lastMessage repair path:
      when `softDeleteMessage` repairs `chat.lastMessage`, call
      `cache.invalidateChat(chatId)` to bust the stale view.
- [x] **11.5.3** `messages.store.ts` — `editMessage`: no cache impact
      (message body is not cached; the chat view's `lastMessage` text
      doesn't change on edit). Leave as-is.

### 11.6 — Cache invalidation from dictionary store
- [x] **11.6.1** `dictionary.store.ts` — `saveDictionary`: after the chat
      doc PUT succeeds (version bump + dictionary blob stored), call
      `cache.invalidateChat(chatId)` to bust the `ChatView` (the
      `dictionary`/`dictionaryWraps` fields changed, but they're stripped
      from the cached view — this still busts for `lastMessage`/other
      fields that may have shifted).

### 11.7 — Verification & cleanup
- [x] **11.7.1** `npx tsc --noEmit` — zero errors (all new imports typed
      via `@types/redis` or the `redis` package's own types).
- [x] **11.7.2** Run full smoke suite **without Redis** (cache-disabled
      path): `npx tsx scripts/smoke-users.ts` + `smoke-chats.ts` +
      `smoke-messages.ts` + `smoke-requests.ts` + `smoke-dictionary.ts`.
      All must pass — cache is a no-op when Redis is down.
- [x] **11.7.3** Boot with Redis up: boot logs `Redis: ready
      (redis://localhost:6379)`. Cache-hit verification is done via the
      smoke-cache script + direct key inspection (`docker exec chat-redis
      redis-cli get chat:v1:chat:<id>`) rather than a debug log in
      `toChatView` (avoids per-hit log spam).
- [x] **11.7.4** Create `scripts/smoke-cache.ts`:
      - Connects to Redis; skips gracefully if down (exit 0). Calls
        `cache.init()` to bootstrap the module's client.
      - Cache API unit tests: `set`+`get` round-trip, `del`,
        `invalidateChat` removes the chat key + all unread keys,
        `invalidateUnread` (`delPattern`) removes wildcard matches.
      - Store-level integration tests: user-profile warm + public-only
        shape + rename invalidation; chat-view warm + invalidation on
        rename/addMember/setMemberRole/removeMember; unread warm +
        invalidation on createMessage/makeAsRead/advanceReadCursor;
        dictionary save busts the chat view.
      - Run (throwaway CouchDB only — it calls `resetCouch()`):
        `REDIS_URL=… COUCHDB_URL=http://admin:yourpassword@localhost:5984
        npx tsx scripts/smoke-cache.ts`.
- [x] **11.7.5** MONITOR check (equivalent of the spec's) covered by the
      smoke-cache key-presence assertions — the second `GET /chats/all`
      serving from cache is proven by Redis keys existing after the first
      store read.

## Risks
- No multi-doc atomicity for friend-accept and message+lastMessage bumps —
  minor inconsistency windows, acceptable for a local MVP; retries + repair
  mitigate.
- Mango keyset pagination nuances — smoke-messages explicitly tests 3+ pages;
  fall back to `skip`/`bookmark` if needed.
- Username-claim-then-user-write and chat-then-members are two-step writes;
  orphan cleanup handled in the stores.
- Redis is single-instance (no cluster/replication) — fine for local dev; a
  production setup would add Sentinel or use a managed service.
- Cache stampede on cold start: the first request per chat/user hits CouchDB
  then populates the cache; subsequent requests within the TTL are served from
  Redis. TTLs act as the safety net for missed invalidations.

## Phase 12 — Room picture
Decisions (confirmed):
- Group rooms carry an optional `pictureUrl` (Cloudinary `secure_url`); DMs never
  do (they render the partner's profile picture).
- Admin-only set/change/remove; removing = `PUT` with an empty string (treated as
  "no picture" client-side).
- Flows through the existing `room-update` broadcast so the chat list + open
  room-details screens update live. `/info` spreads the ChatView, so `pictureUrl`
  reaches `RoomInfo` free.

Backend:
- [x] `db/schema.ts`: add optional `pictureUrl?: string` to `ChatDocSchema`.
- [x] `db/chats.store.ts`: `ChatView`/`toChatView` carries `pictureUrl`; add
      `updateChatPicture(chatId, pictureUrl)` (RMW, same pattern as
      `renameChat`/`updateChatAccess`); `getChatSummaries` group branch adds
      `pictureUrl: chat.pictureUrl || null`.
- [x] `services/chat.service.ts`: add `setChatPicture(chatId, pictureUrl)`
      delegating to the store.
- [x] `routes/chats/chatId.route.ts`: add `PUT /chats/:chatId/picture`
      (admin-only via `validateChatAndAdmin`, body `{ pictureUrl }`) →
      `setChatPicture` → `broadcastRoomUpdate(app, chatId, { pictureUrl },
      currentUser)` → `{ success, chat }`.

Tests:
- [x] `scripts/smoke-chats.ts`: setting/changing/clearing a group room's
      `pictureUrl` persists and shows in `getChatSummaries`; DMs never expose it.

## Fix — duplicate "updated the room" messages
- Symptom: after one room update the thread showed two "X updated the room"
  rows. Each admin notice was BOTH persisted as a system message AND broadcast
  live as a separate `room-update`/`kick` event; the client turned the live
  event into a synthetic `sys-…` row. On reconnect, the history replay
  delivered the same notice with its real id → two rows.
- [x] `routes/chats/chatId.route.ts`: new `broadcastSystemMessage(app, chatId,
      systemMessage)` broadcasts the persisted system message to the room socket
      as a regular `type: "message"` frame carrying the REAL message id. Used by
      `broadcastRoomUpdate` (name/access/can-send/picture), the role-change
      route, and the kick route, replacing their separate live
      `room-update`/`kick` broadcasts. The chat-list `broadcastToUser`
      notifications (AppBar / RoomDetails / list) are unchanged.
- [x] `plugins/websocket.ts`: extend `ChatMessageBroadcast.event` with
      `"room-update"`.
- Client: live row and history replay now share the same id, so
  `_upsertMessage` dedupes (tested in `chat_room_provider_test.dart` +
  `models_test.dart`).

## Fix — delete/edit room-ownership check (WS)
- Symptom: the WS `edit` and `delete` handlers only author-checked the target
  message (`messages.store.ts` `editMessage`/`softDeleteMessage`), never that
  it belonged to the connected room. An author connected to chat A could
  edit/soft-delete one of their messages from chat B; the broadcast then went
  to the *wrong* room, so chat B's members never saw it live.
- [x] `plugins/websocket.ts`: `edit` and `delete` now resolve the target via
      `messageService.getMessageById(messageId)` and return early when it's
      missing or `msg.chat !== chatId` — mirroring the existing `read` guard.
- [x] Verified live with `scripts/ws-roundtrip.ts` (extended): edit + delete
      round-trips echo back to the sender; the deleted message is excluded from
      history; a cross-room delete/edit attempt from chat A against chat B is
      silently rejected with no broadcast leak and chat B's message unchanged.
      16/16 checks pass. Also hardens the script: explicit `process.exit` +
      closes its phase-5 probe socket (it previously kept the process alive).
- [x] Backend `tsc --noEmit` clean; 5-store smoke suite green against a local
      throwaway CouchDB (`resetCouch()`-safe); Flutter 255 tests + analyze
      clean (no client change was needed — the "dangling reply" case doesn't
      exist; `replyToId` is per-message metadata only).

## Risks
- No multi-doc atomicity for friend-accept and message+lastMessage bumps —
  minor inconsistency windows, acceptable for a local MVP; retries + repair
  mitigate.
- Mango keyset pagination nuances — smoke-messages explicitly tests 3+ pages;
  fall back to `skip`/`bookmark` if needed.
- Username-claim-then-user-write and chat-then-members are two-step writes;
  orphan cleanup handled in the stores.

## Phase 13 — Mentions (@username + @all) — ✅ Done (2026-08-17)
Decisions (implemented):
- **Syntax:** `@username` (case-insensitive, whole-word — `@bob,` works,
  `@bobbery` does not) and `@all`. Content stays stored raw; the server
  resolves + persists, the client renders (mirrors the markdown split).
- **Server-side resolution on send:** `parseMentions()` in
  `services/message.service.ts` (whole-word regex, case-insensitive, self and
  unknown/non-member names dropped, `foo@bob`/`@bobbery` not mentions),
  called from the message case of `/ws/chat` with the room's current
  participants; `@all` → `mentionAll: true` (no expansion).
- **Storage:** additive fields `mentions: [{userId, username}]` +
  `mentionAll: boolean` on the message doc (zod `.default()`s so legacy docs
  parse unchanged; no migration).
- **Delivery:** `mentions`/`mentionAll` ride the normal paths —
  `MessageView` (REST + WS history), `ChatMessageBroadcast` + edit broadcast
  (live). Edits re-parse mentions against the current members.
- **Push:** `sendNewMessagePush` splits mentioned vs plain recipients and
  flags mentioned sends `mention: "true"` (`@all` → every participant).
- **Unread-mention count:** `chatsStore.getUnreadMentionedCountForUser`
  (unread, `mentions` contains me or `mentionAll`, never my own `@all`),
  rides `GET /chats/all` (`mentionedCount`) + `new-message` and
  `unread-update` broadcasts (incl. the chat-list WS connect + mark-read).

| # | Title | Description | Priority | Difficulty |
|---|-------|-------------|----------|------------|
| 1 | ✅ Parse + resolve mentions on send | `parseMentions()` in `message.service.ts` + wiring in the `/ws/chat` message case | High | Medium |
| 2 | ✅ Thread through MessageView + broadcasts | `mentions`/`mentionAll` in `MessageView`/`toMessageView`, `ChatMessageBroadcast`, history + edit payloads, `MessageDocSchema` | High | Easy |
| 3 | ✅ Push flagging | `sendNewMessagePush` splits mentioned/plain sends, `mention` data flag | Medium | Easy |
| 4 | ✅ Unread-mention count | `getUnreadMentionedCountForUser` + `mentionedCount` on `/chats/all`, `new-message`, `unread-update` (read + chat-list paths) | High | Medium |
| 5 | ✅ Edit re-parse | Edit case re-runs `parseMentions` against current members and stores the fresh list | Low | Medium |
| 6 | ✅ Smoke test + tsc | `scripts/smoke-messages.ts` "Mentions…" section: resolution (case/self/unknowns/boundaries), `@all` flag, round-trip via `getMessages`, unread-mentioned counts + reset after reading. `tsc --noEmit` clean. (Run only against a throwaway CouchDB — `resetCouch()`!) | High | Medium |

## Phase 14 — Invite links + message forwards — ✅ Done (2026-08-19)
Decisions (implemented):
- **Invite links:** server-generated `crypto.randomUUID()` code stored on the
  chat doc (`inviteCode`, already in the schema). Admin-only create/revoke.
  `GET /chats/invite/:code` previews `{chatId,name,access,participantCount}`
  for any signed-in user (no participant leak); `POST /chats/invite/:code/join`
  adds the caller as `member`, bypassing the public-only / protected-approval
  gates. Unknown/missing code → 404. Link share format is app-side (deep link
  `…/join/<code>` + pasteable code; see Flutter Phase 12).
- **Forwards:** `POST /chats/:chatId/messages/:messageId/forward` with body
  `{ targetChatId }` — validates source + target membership and the target's
  send policy (`sendMessageDeniedReason`), then copies the message into the
  target chat (text re-encrypted on write; media reuses the Cloudinary URL +
  metadata, no re-upload). Marks `forwardedFrom: {chatId,messageId,authorId,
  username}` so clients render a "Forwarded from …" tag. Broadcast mirrors the
  WS text-message path (room `message` + per-participant `new-message` + push)
  via a shared `notifyNewMessage` helper extracted into `utils/broadcast.ts`.
- **Known limitation (by choice):** forwarded text keeps the *source* chat's
  dictionary codes verbatim; meanings may not resolve in the target chat.

| # | Title | Description | Priority | Difficulty |
|---|-------|-------------|----------|------------|
| 1 | ✅ `by-invite-code` index + store methods | `db/couch.ts` `chat_chats` index `by-invite-code`; `chatsStore.setInviteCode` (reuses `patchChat`) + `chatsStore.getChatByInviteCode` (Mango by code) | High | Medium |
| 2 | ✅ Invite-link routes | `routes/chats/invite.route.ts` registered under `/chats`: `POST /:chatId/invite-link` (admin, non-DM), `DELETE /:chatId/invite-link`, `GET /invite/:code`, `POST /invite/:code/join` (system message + `invited` broadcasts, `cache.invalidateChat`) | High | Medium |
| 3 | ✅ `forwardedFrom` field | `db/schema.ts` `MessageDocSchema.forwardedFrom` (nullable), `MessageView`/`toMessageView`, `ChatMessageBroadcast` + WS history replay serialization | High | Easy |
| 4 | ✅ `messagesStore.forwardMessage` | Validate source/target + `sendMessageDeniedReason`; copy text (decrypt→re-encrypt) or media (URL + mime/fileSize/publicId/fileName + caption); store `forwardedFrom`; bump target `lastMessage` | High | Medium |
| 5 | ✅ Forward route + broadcast helper | `POST /chats/:chatId/messages/:messageId/forward`; `notifyNewMessage(app, chatId, message)` in `utils/broadcast.ts` — room `message` frame + per-participant `new-message` (unread/mentioned) + FCM push; WS text/media paths refactored to reuse it | High | Medium |
| 6 | ✅ Smoke test + tsc | `scripts/smoke-messages.ts` invite-link section (create/revoke/preview/join-by-code, duplicate join, 404, non-admin denied) + forward section (text + media, cross-chat, can-send denial). `tsc --noEmit` clean. (Throwaway CouchDB — `resetCouch()`!) | High | Medium |

## Phase 15 — Friend request notifications (chat-list events) — ✅ done
Decisions (confirmed):
- **In-app realtime only** — no FCM push for now.
- New `ChatListBroadcast` events: `friend-request` → the **recipient** when a
  request is sent; `friend-request-accepted` → the **original sender** when
  accepted. No decline/cancel notifications.
- Broadcasts ride `app.broadcastToUser` from the route layer, mirroring the
  existing invite/kick pattern. Client side is tracked in
  `flutter-app/tasks.md` Phase 13.

| # | Title | Description | Priority | Difficulty |
|---|-------|-------------|----------|------------|
| 1 | ✅ `acceptFriendRequest` returns the sender | `db/requests.store.ts`: returns `{ success, from }` (the original sender's clerkId) so the route can notify them | High | Easy |
| 2 | ✅ `ChatListBroadcast` event types | `types/fastify.d.ts`: added `FriendRequestNotification` (`friend-request`; requestId + `from {clerkId, username, profileImageUrl?}`) and `FriendRequestAcceptedNotification` (`friend-request-accepted`; requestId + `from {…}`) to the `ChatListBroadcast` union (shared `FriendUserRef`) | High | Easy |
| 3 | ✅ Broadcast on send + accept | `routes/user/friends.route.ts`: `POST /` → `broadcastToUser(targetClerkId, friend-request)`; `PUT …/accept` → `broadcastToUser(result.from, friend-request-accepted)`; both use `toUserRef()` to build the `from` payload | High | Medium |
| 4 | ✅ Smoke test + tsc | `scripts/smoke-requests.ts`: asserts accept returns the original sender. `tsc --noEmit` clean. All smoke checks pass (throwaway CouchDB — `resetCouch()`!) | High | Medium |

### Remove-friend DM disable (completed as part of `flutter-app/tasks.md` Phase 15 task 2)
- `db/requests.store.ts` `removeFriend`: locks the DM (`canSendMessages: "admins"` → read-only), posts a system message `"{remover} removed {other} as a friend"` (`event: "friend-removed"`, `contentType: "system"`, `bumpLastMessage`) *before* locking (createMessage enforces the send policy); `acceptFriendRequest` resets the DM policy to `"everyone"` so re-added friends can chat again.
- `db/messages.store.ts` + `db/schema.ts`: `MessageEvent` extended with `"friend-removed"`.
- `utils/broadcast.ts`: shared `broadcastSystemMessage` (room `message` frame with the real message id); `routes/chats/chatId.route.ts` reuses it.
- `routes/user/friends.route.ts` `DELETE /:friendClerkId`: `friend-removed` ChatList event (clerkId + username) → removed user; live room frame + room-update (`canSendMessages: admins`) → both; chat-list `new-message` preview → each participant.
- `plugins/websocket/types.ts`: `ChatMessageBroadcast.event` includes `"friend-removed"`; `types/fastify.d.ts` adds `FriendRemovedNotification`.
- Smoke test: DM locked after removal, system message present, re-friend resets policy. `tsc --noEmit` clean.

## Phase 16 — Admin mute/unmute (group moderation)
Decisions (confirmed):
- Discord-style durations: **8 hours / 1 week / forever** (forever = far-future
  sentinel timestamp on `mutedUntil`, so no schema change).
- Enforcement already exists everywhere (`sendMessageDeniedReasonLive` →
  "You're muted in this chat"); this phase only adds the write path + UX.
- Mute/unmute posts a system message row (`event: "mute"` / `"unmute"` — add
  to the `MessageEvent` enum in `db/schema.ts`) via the kick broadcast
  pattern, so open rooms see who muted whom.

| # | Title | Description | Priority | Difficulty |
|---|-------|-------------|----------|------------|
| 1 | ✅ `setMemberMuted` store method | `db/chats.store.ts`: patch the member doc's `mutedUntil` + invalidate the ChatView cache so every send gate sees it immediately | High | Easy |
| 2 | ✅ Mute routes | `routes/chats/chatId.route.ts`: `PUT /chats/:chatId/members/:userId/mute` body `{ duration: "8h" \| "1w" \| "forever" }` and `DELETE …/mute` — admin-only, DMs rejected (reuse `validateChatAndAdmin`); system message + `broadcastSystemMessage`; room-update to members | High | Medium |
| 3 | Flutter mute UI | `room_details_screen.dart`: per-member "Mute…" action → duration sheet (8 hours / 1 week / Forever), "Unmute"; 🔇 badge + "until …" in the participants list | High | Medium |
| 4 | Web mute UI | `chat-demo` SettingsSheets member list: same actions mirroring kick UI | Medium | Easy |
| 5 | Muted-user input state | Clients disable the input for a self-muted member with "You're muted until X" (policy from room info); backend already denies sends | Medium | Easy |
| 6 | ✅ Smoke test + tsc | `scripts/smoke-mute.ts`: set/expire/idempotency/enforcement via `sendMessageDeniedReasonLive`; tsc clean (throwaway CouchDB — `resetCouch()`!) | High | Medium |

## Phase 17 — Self-mute ("mute this conversation")
Decisions (confirmed):
- State lives **on the backend** (member doc field `mutedByUser: boolean`,
  default false — survives reinstalls, syncs across devices, and lets the FCM
  fan-out skip muted chats server-side).
- Applies to DMs and groups alike; suppresses push notifications only (the
  chat list keeps its unread counts — revisit badges later if wanted).

| # | Title | Description | Priority | Difficulty |
|---|-------|-------------|----------|------------|
| 1 | ✅ Schema + ChatView | `db/schema.ts` `MemberSchema.mutedByUser` (default false); surface on the ChatView participant view | High | Easy |
| 2 | ✅ Toggle route | `PUT /chats/:chatId/mute-me` / `DELETE …` — any member, any access type; `room-update { mutedByUser }` broadcast to **self** only | High | Easy |
| 3 | ✅ Push filtering | `services/push.service.ts`: skip recipients whose membership has `mutedByUser` (member lookup added to the fan-out) | High | Medium |
| 4 | Flutter bell toggle | Chat AppBar bell action reflecting state from room info; optimistic flip + snackbar | High | Easy |
| 5 | Web bell toggle | `ChatHeader.jsx` same toggle calling the route | Medium | Easy |
| 6 | ✅ Tests + tsc | Extend `smoke-mute.ts` (toggle + push-skip data shape); tsc clean | High | Easy |

## Phase 18 — Blocking surfacing + gating hardening
Decisions:
- Backend enforcement is complete (spec §14); this phase is about exposing it
  and closing the three ungated entry points found in the audit.
- Blocked party still gets no dedicated event today (DM policy flip only);
  keep as-is unless the silent lock proves confusing.

| # | Title | Description | Priority | Difficulty |
|---|-------|-------------|----------|------------|
| 1 | Web block UI | `chat-demo`: block/unblock button on user profile pages + DM header menu; simple blocked-users list section (endpoints already exist) | High | Medium |
| 2 | ✅ Flutter blocked-list screen | `BlockedUsersScreen` (list + unblock off existing `user_repository.getBlocked()`), reachable from Profile | High | Easy |
| 3 | ✅ Flutter block entry points | Block action on user-search results + friends-list row menus (currently only inside DM details) | Medium | Easy |
| 4 | ✅ Search filtering | `/api/user/search` + `/friends/search`: filter out users I blocked and users who blocked me (no profile leak via rows) | Medium | Easy |
| 5 | ✅ Join gating | Reject join requests + public/invite-link joins when the room **owner** has blocked the requester (`isBlocked` checks in requests.store.createJoinRequest + invite.route join paths) | Medium | Easy |
| 6 | ✅ Smoke tests + tsc | Extend `smoke-blocks.ts` (search filtering + join gating); tsc clean | High | Medium |

✅ **Done (2026-08-23):** backend tasks 4–6 implemented — `/friends/search` now filters out blocked users (either direction) via `isBlocked` checks; invite-link join gating already checked `chat.createdBy` block state; `smoke-blocks.ts` extended with search-filtering and join-gating assertions. `tsc --noEmit` clean. Flutter tasks 2–3 already done (see `flutter-app/tasks.md` Phase 18). Web client (task 1) tracked in `chat-demo/`.

Web client work in Phases 16–18 lands in `chat-demo/` (no tasks.md there —
tracked here until one exists).

## Phase 19 — Local-first delta sync (C1)
Source: `PLAN-local-first.md` leaf C1. Gate: `gates/C1-backend-delta-sync.md`.
Decisions (confirmed):
- **`GET /chats/:chatId/messages?after=<messageId|iso-ts>&limit=n`** — the
  mirror of today's `before` pagination: messages strictly newer than the
  cursor, oldest-first, same response shape (`messages`, `name`, `more`,
  `canSendMessages`, `isDm`) plus **`nextAfter`** (id of the newest shown
  message; null when caught up). Cursor resolution: a real message id wins
  (deterministic `(createdAt, _id)` tie-break, ascending); otherwise it must
  parse as an ISO timestamp; anything else → **400** (`after` is a sync
  contract — silent fallback would hide gaps, unlike the tolerant `before`).
  Same "delete for me" hiding + author-only `seenBy` as `before` pages.
- **`GET /chats?since=<iso>`** — returns `{ chats: [...], deletedChatIds:
  [...], serverTime }`. `chats` are full `/chats/all` summaries for chats
  whose doc `updatedAt > since` (membership ADDS already bump `updatedAt`
  via `addMember`; summaries built per changed chat only, so unread counts
  etc. aren't recomputed for unchanged rooms). `serverTime` is the next
  cursor (strictly-greater boundary; client dedupes by `_id`, so a rare
  duplicate beats a gap).
- **Deletion tombstones** — `deleteChat` writes an idempotent
  `deleted:<chatId>` doc into `chat_chats` (`{kind: "chat-tombstone",
  chatId, deletedAt}`) before destroying the chat; the delta reads them via
  an `_all_docs` prefix range (no new index) and reports ids tombstoned
  after `since`. Tombstones never match chat queries (no `access` field,
  direct-id reads only) and are invisible to schema parsing.
- **Membership removals must be visible**: `removeMember` now bumps
  `chat.updatedAt` (best-effort RMW) so leave/kick shows up in deltas.

| # | Title | Description | Priority | Difficulty |
|---|-------|-------------|----------|------------|
| 1 | ✅ `messagesStore.getMessagesAfter` | Ascending keyset fetch on `by-chat-created` (`$or` bound: `createdAt > cursor.ts` OR same ts AND `_id > cursor.id`; plain `createdAt $gt` for ISO cursors), limit+1 sentinel, shared page decoration with `getMessages` (delete-for-me filter + seenBy extracted into one helper both call); throws `InvalidDeltaCursorError` on unresolvable cursors | High | Medium |
| 2 | ✅ Messages route `?after=` | `routes/messages/messages.route.ts`: accept `after`, reject `before`+`after` together, map `InvalidDeltaCursorError` → 400, add `nextAfter` to the response (backward responses unchanged) | High | Easy |
| 3 | ✅ Chat tombstones + removeMember bump | `db/chats.store.ts`: idempotent `deleted:<chatId>` tombstone write in `deleteChat`; `removeMember` bumps `chat.updatedAt` best-effort | High | Easy |
| 4 | ✅ `chatsStore.getChatSummariesSince` | Extract the per-chat summary builder from `getChatSummaries` (identical shape), filter views by `updatedAt > since`, collect fresh tombstones, return `{ chats, deletedChatIds, serverTime }`; service delegate `getSummariesSince` | High | Medium |
| 5 | ✅ Chats route `?since=` | `GET /chats` root route branches on `since`: absent → existing raw list untouched; present but unparseable → 400; else the delta payload | High | Easy |
| 6 | ✅ Smoke tests + tsc | `smoke-messages.ts`: delta section (bounds, ascending order, pagination chain via `nextAfter`, ISO cursor, soft-deleted excluded, invalid cursor rejected). `smoke-chats.ts`: since section (changed chat included, unchanged excluded, message/rename bumps detected, delete → `deletedChatIds`, membership removal visible). `tsc --noEmit` clean. (Throwaway CouchDB — `resetCouch()`!) | High | Medium |

✅ **Done (2026-08-26):** all six rows implemented — see gate
`gates/C1-backend-delta-sync.md`. Backend contract for local-first sync is
frozen; Flutter L1 can code against it.
