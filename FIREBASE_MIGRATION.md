# Firebase Migration — MongoDB → Firestore

Status: **in progress** — phases 1–6 done (2026-08-13). Phase 7 (cutover) pending.

Completed so far:
- `db/firestore.ts` — emulator-aware Firestore client (lazy init, shares the
  firebase-admin app with push). Wired into `server.ts` non-fatally; server
  logs emulator/live mode and keeps running on MongoDB meanwhile.
- `db/users.store.ts` — Firestore user store keyed by Clerk ID with
  username uniqueness via `usernames/{username}` claimed in transactions.
- `db/chats.store.ts` — chat store: `chats/{chatId}` meta + `members/{userId}`
  subcollection; DM doc ID = dmKey (atomic get-or-create); chat list via
  collectionGroup on the `userId` field; permission helpers; read-state;
  unread-count query (exercised once phase 4 lands).
- `db/messages.store.ts` — message store: create/edit/hard+soft delete,
  cursor pagination (see emulator-cursor note below), media query, replyTo
  population, AES round-trip (ciphertext on disk, decrypted on read), and a
  batch bump of `chat.lastMessage`. `getUnreadCountForUser`/`makeAsRead` now
  exercised end-to-end.
- `db/requests.store.ts` — friend requests (`friendRequests/{fromId_toId}`,
  sorted pair; directional from/to fields) and join requests
  (`chatRequests/{chatId_userId}`). Mutual friendship on accept happens in a
  transaction; accept/decline/cancel/remove enforce the same authorization
  as the routes. Typed `RequestError` codes map to HTTP at cutover.
- `db/dictionary.store.ts` — encrypted dictionary embedded in the chat doc
  (same as Mongo), version strictly increasing checked in a transaction,
  participants enriched with registered device keys.
- `users.store.ts` extras — `registerPushToken`, `registerEncPublicKey`
  (version bump via increment), `getUsersByClerkIds` (10-value `in` chunks)
  and `getPushTokens` for the push sender.
- `scripts/smoke-users.ts` (11) + `smoke-chats.ts` (18) + `smoke-messages.ts`
  (23) + `smoke-requests.ts` (22) + `smoke-dictionary.ts` (17) — all pass
  against the emulator.

### Emulator cursor gotcha (pagination)
The Firestore emulator applies `startAfter`/`endBefore` cursors as if the
query were ASCENDING even for DESC queries, so a DESC query with a cursor
returns the wrong page. Workaround (correct on emulator AND production):
first page = plain DESC fetch (no cursor); older pages = ASC orderBy with
`endBefore(createdAt, id)` varargs (array-form cursors also return empty on
the emulator). Composite (createdAt, docId) ordering keeps pages
deterministic when messages share a timestamp.
- `firebase.json` (emulator config) + `FIRESTORE_EMULATOR_HOST` documented
  in `.env.example`.
- Whole backend passes `tsc --noEmit` (0 errors).

Replaces Mongoose/MongoDB Atlas with **Cloud Firestore** via the `firebase-admin`
SDK already installed (used by `services/push.service.ts`).

## Scope

| Stays | Changes |
|---|---|
| Fastify server + all REST routes | `schema/*.ts` (Mongoose) → Firestore reads/writes |
| WebSocket realtime layer (`plugins/websocket.ts`) | `services/*.ts` internals (public method signatures unchanged) |
| Clerk auth + JWT verification | — |
| Cloudinary media uploads | — |
| FCM push (already Firebase) | — |
| **Client contract (REST + WS JSON)** | — |

The client contract is byte-for-byte identical. Only persistence changes.

## Decisions (confirmed)

- **Firestore**, not Realtime DB (data needs queries, cursor pagination, transactions).
- **Fresh start** — no migration of existing Atlas data.
- **Emulator for dev** (`FIRESTORE_EMULATOR_HOST`), **live project for prod**.

## Schema mapping

| Mongo | Firestore | Notes |
|---|---|---|
| `users` | `users/{userId}` (doc ID = Clerk ID) | friends = `string[]` of Clerk IDs; deviceToken, encPublicKey, encPublicKeyVersion as-is |
| *(unique username)* | `usernames/{username}` → userId | Firestore has no unique indexes; create in a transaction |
| `chats` | `chats/{chatId}` | name, access, inviteCode, dmKey, createdBy, lastMessage, lastMessageAt, canSendMessages, dictionary + dictionaryWraps (embedded, size-capped) |
| participants (embedded) | `chats/{chatId}/members/{userId}` | role, mutedUntil, lastReadMessage, lastReadAt; chat list via `collectionGroup('members').where('userId', ==, me)` |
| `messages` | `messages/{messageId}` | chatId, authorId, content/iv/authTag (ciphertext), contentType, event, replyTo, file fields, `serverTimestamp()` |
| pagination | `orderBy('createdAt', 'desc').startAfter(cursor)` | same before-cursor semantics, limit N+1 for hasMore |
| unread count | `count()` query | same semantics |
| `friendRequests` | `friendRequests/{fromId_toId}` (sorted pair) | doc ID prevents duplicates |
| `chatRequests` | `chatRequests/{chatId_userId}` | doc ID prevents duplicate pending requests |
| DM `dmKey` unique | DM doc ID = dmKey | `getOrCreateDM` = atomic set, no race |
| invite code sparse index | `inviteCodes/{code}` → chatId | — |

## Query/consistency notes

- **Unique keys** (username, dmKey, invite code) are enforced via ID-collections
  + Firestore transactions — never by unique indexes.
- **Multi-document writes** use `runTransaction`/`WriteBatch`:
  user+username create · message insert + chat.lastMessage bump ·
  friend accept (both users + request) · DM create.
- **Chat list is N+1** (members query + 1 read per chat). Fine on the free tier
  at MVP scale; denormalize chat previews into membership docs only if it
  becomes hot.
- **`getChatByName`** becomes exact/prefix match. Mongo had a text index —
  substring search is the one real downgrade. Add Meilisearch/Algolia later
  if fuzzy room discovery matters.
- 1 MiB Firestore doc limit: chats stay small (dictionary blob capped at 64 KiB,
  wraps ≤ 100 × 1 KiB). Messages are tiny.

## Phases

1. **Scaffold** — Firestore init (emulator-aware, shared with push's admin init),
   `db/` access layer. `npm run dev` connects to emulator when
   `FIRESTORE_EMULATOR_HOST` is set, else the live project.
2. **Users** — `users` + `usernames` + `getOrCreateUserById` / `getOrCreateUser`
   (the hot path: every request + WS message touches it).
3. **Chats / DMs** — chat CRUD, DM get-or-create, chat list (collectionGroup),
   unread counts, read-state updates.
4. **Messages** — create/edit/soft-delete, pagination, media query. Encryption
   round-trip in `utils/ecryptHelper.ts` untouched.
5. **Requests** — friend + join (chatRequest) flows.
6. **Dictionary + push token** — mostly mechanical doc reads/writes.
7. **Verify** — `tsc --noEmit`: zero new errors (79 pre-existing stay); emulator
   smoke test (create user → DM → messages → unread); Flutter app E2E
   (129 tests + `./run_linux.sh` against emulator-backed backend).
8. **Cutover** — delete `schema/`, `mongoose` dep, `MONGODB_URI` from `.env` /
   `.env.example`; README + RUN.md env tables updated.

## Env

| Var | Dev | Prod |
|---|---|---|
| `GOOGLE_APPLICATION_CREDENTIALS` | (emulator ignores) | service-account JSON path (ADC) |
| `FIRESTORE_EMULATOR_HOST` | `localhost:8080` | unset |
| `FIREBASE_PROJECT_ID` / `FIREBASE_CLIENT_EMAIL` / `FIREBASE_PRIVATE_KEY` | unset | set (for push + Firestore live) |

`firebase-admin` initializes Firestore lazily; push no-ops without credentials
as today.

## Risks

- **Substring search loss** (see above) — biggest functional downgrade.
- Emulator data resets on restart — dev-only, acceptable.
- Firestore read cost on chat list (N+1) — fine at MVP scale.
