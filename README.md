# chat-system

**Live interactive demo:** [link2004tw.github.io/projects/chat-platform/](https://link2004tw.github.io/projects/chat-platform/) — screen tour, encrypted code-word dictionary and code-word message demos for the platform.

Backend for **LinkChat** — a chat platform whose Flutter client is
[linkchat](https://github.com/Link2004tw/linkchat).

A Fastify 5 + TypeScript API and realtime server: REST for the data model,
WebSockets for live messaging, CouchDB as the sole datastore, Clerk for
identity, Cloudinary for media, FCM for push.

## What's here

| Layer | What it does |
|---|---|
| **REST** (`/api`) | chats & rooms (list, search, create, join, settings, roles), DMs, friends & friend requests, invites & invite links, join requests, messages (REST fallback), users (profile, blocking, push tokens), media upload |
| **WebSockets** | `/ws/chat` — per-room live messages, edits, deletes, typing, presence, and the media upload protocol (`file-start` → chunks → `file-complete`). `/ws/chat-list` — live chat-list updates (`new-message`, `unread-update`), `mark-read` |
| **Auth** | Clerk JWTs — `Authorization: Bearer` for REST; WebSockets authenticate with the JWT in the `Sec-WebSocket-Protocol` header (`chat, <jwt>`), never a URL query param |
| **Data** | CouchDB — 7 databases (`chat_users`, `chat_usernames`, `chat_chats`, `chat_members`, `chat_messages`, `chat_friendrequests`, `chat_chatrequests`) and Mango indexes, created idempotently at boot. Optional Redis read-through cache (disabled when `REDIS_URL` is unset) |
| **Media** | Uploaded over the WebSocket (10 MB cap), content-sniffed server-side with `file-type`, stored on Cloudinary |
| **Push** | FCM via `firebase-admin`; enabled when the `FIREBASE_*` vars are set, otherwise it no-ops safely |
| **Hardening** | helmet, CORS allow-list (localhost dev regex + `CORS_ORIGINS`), global rate limit (100 req/min) plus per-user per-action limits backed by Redis with an in-memory fallback, zod validation, internal errors never leak to clients |

Messages are stored encrypted (`content` + `iv` + `authTag` +
`encryptionVersion`), and the per-chat code-word dictionary is end-to-end
encrypted — see [SECURITY-NOTES.md](SECURITY-NOTES.md) for the design and its
accepted risks.

## Permissions, rooms and invites

The full model lives in [DOCS/chat-system-spec.md](DOCS/chat-system-spec.md):
room types (`direct` / `public` / `protected` / `private`), roles
(`owner` > `admin` > `member` > `guest`), friendship rules, invites, invite
links, join requests, room settings, the message send policy, and the API
quick reference.

## Run locally

Requires Node 20+, Docker (CouchDB + Redis) and a Clerk instance.

```bash
cp .env.example .env    # fill in COUCHDB_URL, Clerk keys, Cloudinary, MESSAGE_ENCRYPTION_KEY
docker compose up -d    # CouchDB on :5984, Redis on :6379
npm install
npm run dev             # tsx watch on :3001; Swagger UI at http://localhost:3001/docs (dev only)
```

No Redis? Leave `REDIS_URL` empty and the cache layer no-ops. No FCM? Leave
the `FIREBASE_*` vars unset and push is disabled.

### Environment variables

See [.env.example](.env.example) for the complete annotated template.

| Variable | Required | Purpose |
|---|---|---|
| `PORT` | no (default `3001`) | HTTP port |
| `COUCHDB_URL` | **yes** | CouchDB server URL (root, no database path) |
| `CLERK_SECRET_KEY` / `CLERK_PUBLISHABLE_KEY` | **yes** | Clerk instance credentials (the Frontend API URL is derived from the publishable key) |
| `CLERK_JWT_KEY` | no | PEM public key for offline JWT verification; without it Clerk's remote JWKS is used |
| `CLERK_FRONTEND_API` | no | Override the Clerk Frontend API URL used by the relay (default: derived from the publishable key) |
| `INVITE_LINK_BASE` | no | Base URL for invite links (`https://<host>/join/<code>`); unset → `chatapp://join/<code>` |
| `CLOUDINARY_CLOUD_NAME` / `_API_KEY` / `_API_SECRET` | **yes** (for media) | Media storage |
| `MESSAGE_ENCRYPTION_KEY` | **yes** | Message encryption key (must match the web client's) |
| `REDIS_URL` | no | Read-through cache; omit to disable |
| `CORS_ORIGINS` | no | Comma-separated browser origins for deployed clients |
| `FIREBASE_*` | no | FCM push credentials; omit to disable push |

## Checks

| Command | What it does |
|---|---|
| `npm run lint` | ESLint |
| `npx tsc --noEmit` | Type check |
| `npm run smoke` | Smoke scripts against a running backend (`smoke-users`, `smoke-chats`, `smoke-messages`, `smoke-requests`, `smoke-dictionary`) |

Additional scripts in `scripts/` cover the WebSocket protocol
(`ws-roundtrip.ts`), rate limits, blocks, mute, caching and media cleanup.

## Docs

- [DOCS/chat-system-spec.md](DOCS/chat-system-spec.md) — permissions, rooms, invites (design reference)
- [COUCHDB_MIGRATION.md](COUCHDB_MIGRATION.md) — the data model and the Firestore → CouchDB migration
- [SECURITY-NOTES.md](SECURITY-NOTES.md) — hardening checklist and accepted risks
- [DOCS/cloudinary-media-cleanup.md](DOCS/cloudinary-media-cleanup.md) — orphaned media cleanup script
- [tasks.md](tasks.md) — implementation log
