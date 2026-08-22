# Chat System — Permissions, Rooms & Invites

> **Last updated:** August 22, 2026
> This document describes who can chat with who, how rooms work, how invites function, and planned future features.

---

## Table of Contents

1. [Core Concepts](#1-core-concepts)
2. [User Relationships (Friends)](#2-user-relationships-friends)
3. [Room Types](#3-room-types)
4. [Room Roles & Permissions](#4-room-roles--permissions)
5. [Starting Conversations](#5-starting-conversations)
6. [Room Invites (Admin → Friend)](#6-room-invites-admin--friend)
7. [Invite Links (Self-Join)](#7-invite-links-self-join)
8. [Join Requests (Protected Rooms)](#8-join-requests-protected-rooms)
9. [Leaving & Kicking](#9-leaving--kicking)
10. [Unfriending & DM Lifecycle](#10-unfriending--dm-lifecycle)
11. [Room Settings (Admin-Only)](#11-room-settings-admin-only)
12. [Message Send Policy](#12-message-send-policy)
13. [Summary Matrix](#13-summary-matrix)
14. [Planned Features](#14-planned-features)

---

## 1. Core Concepts

- **Users** are identified by Clerk IDs. Every user has a username, avatar, and a friends list.
- **Chats** are either **DMs** (direct, 1:1) or **Group Rooms** (2+ members).
- **Membership** is tracked per-chat: each member has a **role** and read-state.
- All user references in the system use Clerk IDs. The server never exposes private keys or credentials.

---

## 2. User Relationships (Friends)

### Friendship Lifecycle

```
User A ──send request──► User B ──accept──► Friends
                           │
                           └──decline──► Request discarded

User A ──cancel──► Request discarded
```

- A **friend request** is sent by one user to another. Both users must have accounts.
- You **cannot** send a friend request to yourself.
- Duplicate pending requests (in either direction) are blocked by the doc ID constraint (`{sortedIdA}_{sortedIdB}`).
- After a request is declined or cancelled, a new request can be sent (the doc is overwritten).
- **Friendship is mutual**: both users' `friends` arrays are updated on accept.
- **Unfriending** removes the friend from both users' lists. The DM between them becomes read-only.

### Friend Search

- Users can search for other users by username prefix (case-insensitive).
- The search results show friendship status: `friends`, `pending`, `respond` (incoming request), or `none`.
- Friends-only search is available via `/friends/search` which filters results to only friends.

---

## 3. Room Types

Every room has an `access` field that determines how users can join:

| Access | Description | Who Can Join | How to Join |
|--------|-------------|-------------|-------------|
| **`direct`** | 1:1 DM between two friends | Exactly 2 friends | Auto-created when friends start a DM |
| **`public`** | Open group room | Any signed-in user | Self-join via `POST /chats/:chatId/join` |
| **`protected`** | Approval-required room | Approved users | Send a join request → admin approves |
| **`private`** | Invite-only room | Invited users only | Admin invite or invite link |

### Access Rules

- **DMs** (`direct`) cannot be converted to group rooms or vice versa.
- **DMs** cannot have invite links, room settings changes, or role management.
- Room access can be changed by an admin (e.g., `public` → `protected`), but **never to `direct`**.

---

## 4. Room Roles & Permissions

### Role Hierarchy

```
owner  >  admin  >  member  >  guest
```

| Role | Capabilities |
|------|-------------|
| **`owner`** | Full control. Can change roles, kick anyone (except self), delete room, change all settings. Transferred on leave. |
| **`admin`** | Can invite friends, kick members, manage room settings (name, picture, description, access, send policy), manage join requests. Cannot kick owner or change roles. |
| **`member`** | Can send messages (if policy allows), leave room, view room info. Cannot change settings or kick/invite. |
| **`guest`** | Read-only. Cannot send messages. (Currently unused in normal flows.) |

### Role Assignment Rules

- **Room creator** becomes `owner` automatically.
- **Owner can change roles** of any member (except self and other owners) between `admin` and `member`.
- **Owner cannot demote themselves** (must leave and transfer ownership first).
- **On owner leave**: ownership transfers to the first admin, then the first member (by join order).
- **On empty room** (last member leaves): the room is deleted entirely.

---

## 5. Starting Conversations

### DM (Direct Message)

**Prerequisite:** Both users must be friends.

```
POST /api/chats/dm/start
Body: { userId: "<targetClerkId>" }
```

- If a DM already exists between the two users, returns the existing `chatId` with `isNew: false`.
- If no DM exists, creates one atomically (sorted `dmKey` as doc ID ensures uniqueness).
- Returns `{ chatId, isNew }`.

### Creating a Group Room

**Prerequisite:** Any signed-in user can create a room.

```
POST /api/chats
Body: {
  name: "Room Name",
  participantIds: ["<clerkId1>", "<clerkId2>"],  // optional
  access: "public" | "private" | "protected",     // default: "public"
  canSendMessages: "everyone" | "admins",          // default: "everyone"
  description: "Optional description"              // max 300 chars
}
```

- Creator becomes the `owner`.
- Pre-added participants become `member` role.
- Room name: 1–50 characters, no newlines.

---

## 6. Room Invites (Admin → Friend)

Only **admins and owners** can invite users to a room. The target user **must be a friend** of the inviter.

### Flow

```
Admin selects friend → clicks "Invite" → Friend is added immediately
```

### API

```
POST /api/chats/:chatId/invite
Body: { username: "<target-username>" }
```

### Rules

- **Inviter must be** `owner` or `admin` of the room.
- **Target must be a friend** of the inviter (server-enforced).
- **Target must not already be** a member of the room.
- **Cannot invite to DMs** (`direct` rooms).
- The target is added **immediately** (no approval step).
- A system message is posted: `"<username> was invited to the room by <admin>"`.
- All room members receive a WebSocket `invited` event.
- The invited user receives a WebSocket `invited` event with the system message.

### What's NOT allowed

- Inviting non-friends (returns 403: "Only friends can be invited to rooms").
- Inviting yourself.
- Inviting someone already in the room.
- Non-admins inviting anyone.

---

## 7. Invite Links (Self-Join)

Invite links allow **any signed-in user** to join a room without an admin invitation. This bypasses the normal access restrictions (that's the point of a link).

### Generating a Link (Admin Only)

```
POST /api/chats/:chatId/invite-link
```

- Admin only. Returns `{ code, url, chatId, inviteCode }`.
- The URL is either `https://<domain>/join/<code>` (if `INVITE_LINK_BASE` is set) or `chatapp://join/<code>` (custom scheme).
- Generating a new link **replaces** the old code (old links stop working).

### Revoking a Link (Admin Only)

```
DELETE /api/chats/:chatId/invite-link
```

- Clears the `inviteCode` from the room. Old links stop working immediately.

### Previewing a Link (Any User)

```
GET /api/chats/invite/:code
```

- Returns `{ chatId, name, access, participantCount }`.
- No participant list is leaked (privacy protection).

### Joining via Link (Any User)

```
POST /api/chats/invite/:code/join
```

- **Works for any room type** (public, protected, private).
- Bypasses the normal access gates — that's the purpose of invite links.
- If already a member, returns `{ chatId, alreadyMember: true }`.
- A system message is posted: `"<username> joined the room via an invite link"`.
- All room members receive a WebSocket `invited` event.

### Link Scope

| Room Type | Link Works? | Notes |
|-----------|------------|-------|
| `public` | ✅ Yes | Redundant (anyone can join freely), but works |
| `protected` | ✅ Yes | Bypasses the join-request approval flow |
| `private` | ✅ Yes | This is the primary way to get into private rooms |
| `direct` | ❌ No | Cannot create invite links for DMs |

---

## 8. Join Requests (Protected Rooms)

Protected rooms require admin approval to join. Users send a **join request** that admins can accept or reject.

### Sending a Request

```
POST /api/chats/:chatId/join-request
```

- Only works for `protected` rooms.
- If already a member, returns 409 conflict.
- If a pending request already exists, the store prevents duplicates.
- Admins/owners of the room receive a WebSocket `join-request` event.

### Viewing Requests (Admin Only)

```
GET /api/chats/:chatId/requests
```

- Returns pending join requests (oldest first) with user info.
- Only admins/owners can view this.

### Responding to a Request (Admin Only)

```
PUT /api/chats/:chatId/requests/:requestId
Body: { action: "accept" | "reject" }
```

- **Accept**: Adds the user as a `member`. A system message is posted.
- **Reject**: The request is marked as rejected. The requester receives a WebSocket `join-request-updated` event with the new status.
- Only admins/owners can respond.

### Request Fields

When a user searches for rooms, protected rooms show `isRequested: true` if the user has a pending request.

---

## 9. Leaving & Kicking

### Voluntary Leave

```
DELETE /api/chats/:chatId/leave
```

- Any member can leave any room (except DMs in some contexts).
- **If the leaver is the owner**:
  - If other members remain: ownership transfers to the **first admin**, then the **first member** (by join order).
  - If no members remain: the room is **deleted entirely**.
- A WebSocket `leave-chat` event is sent to the departing user.
- **A system message is broadcast** to the room: `"<username> left the room"`.

### Admin Kick

```
POST /api/chats/:chatId/kick
Body: { targettedUserId: "<clerkId>" }
```

- **Admins and owners** can kick any member (except the owner).
- You **cannot kick yourself**.
- You **cannot kick the owner**.
- A system message is posted: `"<username> was kicked from the room by <admin>"`.
- The kicked user receives a WebSocket `kicked` event.
- **Kicked users can re-join** freely (via invite link, re-invite by admin, or self-join if public).

---

## 10. Unfriending & DM Lifecycle

When User A unfriends User B:

1. **Friendship removed** from both users' `friends` arrays.
2. **DM becomes read-only**: the DM's `canSendMessages` policy is set to `"admins"`. Since DMs have no admins, **neither user can send messages**.
3. **System message posted**: `"<username> unfriended <other-username>"` in the DM.
4. **WebSocket events**:
   - Both users receive a `room-update` event with the new `canSendMessages` policy.
   - Both users receive a `friend-removed` event.
   - Both users receive a `new-message` event with the system message as the last message preview.
5. **The DM stays in both users' chat lists** — it's not deleted, just frozen.

---

## 11. Room Settings (Admin-Only)

All settings changes require the user to be `owner` or `admin`. Changes are broadcast to all members via WebSocket `room-update` events and a system message is posted.

| Setting | Endpoint | Notes |
|---------|----------|-------|
| **Name** | `PUT /chats/:chatId/name` | 1–50 chars, no newlines |
| **Picture** | `PUT /chats/:chatId/picture` | Must be http(s) URL or empty string to clear |
| **Description** | `PUT /chats/:chatId/description` | Max 300 chars |
| **Access** | `PUT /chats/:chatId/access` | `public`, `protected`, or `private` (never `direct`) |
| **Send Policy** | `PUT /chats/:chatId/canSendMessage` | `"everyone"` or `"admins"` |

### Room Info

```
GET /api/chats/:chatId/info
```

- Returns full room details including participants.
- **Membership gate**: only members can see details for `private` and `protected` rooms. `public` rooms are visible to non-members.
- Admins see pending join requests in the response.

---

## 12. Message Send Policy

The `canSendMessages` field controls who can post messages in a room:

| Policy | Who Can Send |
|--------|-------------|
| `"everyone"` | All members (except guests and muted users) |
| `"admins"` | Only `owner` and `admin` roles |

### Enforcement

The server checks (in order):
1. User must be a **member** of the chat.
2. User must **not be a guest** (guests are always read-only).
3. User must **not be muted** (mute is time-based via `mutedUntil`).
4. If `canSendMessages === "admins"`, user must be `admin` or `owner`.

If any check fails, the message is rejected with a descriptive reason.

---

## 13. Summary Matrix

### Who can do what?

| Action | Owner | Admin | Member | Non-Member |
|--------|-------|-------|--------|------------|
| Send messages | ✅ | ✅* | ✅* | ❌ |
| Create room | ✅ (auto) | — | — | — |
| Invite friend | ✅ | ✅ | ❌ | ❌ |
| Generate invite link | ✅ | ✅ | ❌ | ❌ |
| Revoke invite link | ✅ | ✅ | ❌ | ❌ |
| Join via link | — | — | — | ✅ |
| Send join request | — | — | — | ✅ (protected only) |
| Approve join request | ✅ | ✅ | ❌ | ❌ |
| Kick member | ✅ (not self) | ✅ (not owner) | ❌ | ❌ |
| Change roles | ✅ | ❌ | ❌ | ❌ |
| Change room settings | ✅ | ✅ | ❌ | ❌ |
| Leave room | ✅ (transfers) | ✅ | ✅ | — |
| View room info | ✅ | ✅ | ✅ | ✅ (public only) |
| Start DM | — | — | ✅ (friends only) | ❌ |

*\* Subject to `canSendMessages` policy and mute status.*

### Who can chat with who?

| Scenario | Allowed? | How |
|----------|----------|-----|
| Friend → Friend (DM) | ✅ | `POST /chats/dm/start` |
| Non-friend → Non-friend (DM) | ❌ | Must be friends first |
| Any user → Public room | ✅ | `POST /chats/:chatId/join` |
| Any user → Protected room | ✅ (approval) | `POST /chats/:chatId/join-request` → admin accepts |
| Any user → Private room | ❌ (direct) | Must be invited by admin or use invite link |
| Admin → Invite friend to room | ✅ | `POST /chats/:chatId/invite` |
| Anyone → Join via invite link | ✅ | `POST /api/chats/invite/:code/join` |

---

## 14. Planned Features

### Blocked Users

- **Purpose**: Prevent a specific user from DMing you, seeing your profile, or inviting you to rooms.
- **Scope**: Block applies to DMs, friend requests, and room invites.
- **Implementation notes**:
  - Blocked users list on the user document.
  - Server-side enforcement on DM creation, friend requests, and invite endpoints.
  - Blocked user cannot see the blocker's profile (returns 404 or limited info).
  - UI: block/unblock button on user profiles and DM headers.

### Rate Limiting

> **Status: implemented** (see `utils/rate-limit.ts` + `db/cache.ts incrWindow`).
> Fixed-window counters keyed by `userId + action`; Redis-backed with an
> in-process memory fallback so limits still enforce when Redis is down.
> Returns `429 Too Many Requests` with a `Retry-After` header.

- **Scope**: per-user caps on:
  - Friend requests (10/hour)
  - Room invites (20/hour)
  - Message sending (30/minute — shared counter across REST and WebSocket paths)
  - Join requests (5/hour)
- **Implementation notes**:
  - `@fastify/rate-limit` remains as the coarse global band (100 req/min).
  - Per-room message limits (anti-spam in large rooms) are still open.

---

## Appendix: API Quick Reference

### Chats

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/chats` | Get all chats for current user |
| `POST` | `/api/chats` | Create a new group room |
| `GET` | `/api/chats/all` | Get chat summaries (with previews) |
| `GET` | `/api/chats/search?q=` | Search public/protected rooms |
| `GET` | `/api/chats/by-name/:chatname` | Get chat by exact name |

### Room Management

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/chats/:chatId/info` | Get room details + participants |
| `PUT` | `/api/chats/:chatId/name` | Rename room (admin) |
| `PUT` | `/api/chats/:chatId/picture` | Set room picture (admin) |
| `PUT` | `/api/chats/:chatId/description` | Set room description (admin) |
| `PUT` | `/api/chats/:chatId/access` | Change room access type (admin) |
| `PUT` | `/api/chats/:chatId/canSendMessage` | Change send policy (admin) |

### Membership

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/chats/:chatId/join` | Join a public room |
| `POST` | `/api/chats/:chatId/leave` | Leave a room |
| `POST` | `/api/chats/:chatId/invite` | Invite a friend (admin) |
| `POST` | `/api/chats/:chatId/kick` | Kick a member (admin) |
| `PUT` | `/api/chats/:chatId/members/:userId/role` | Change member role (owner) |

### Invites & Links

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/chats/:chatId/invite-link` | Generate invite link (admin) |
| `DELETE` | `/api/chats/:chatId/invite-link` | Revoke invite link (admin) |
| `GET` | `/api/chats/invite/:code` | Preview room from invite link |
| `POST` | `/api/chats/invite/:code/join` | Join room via invite link |

### Join Requests (Protected Rooms)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/chats/:chatId/join-request` | Request to join (any user) |
| `GET` | `/api/chats/:chatId/requests` | List pending requests (admin) |
| `PUT` | `/api/chats/:chatId/requests/:requestId` | Accept/reject request (admin) |

### DMs

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/chats/dm/start` | Start a DM (friends only) |
| `GET` | `/api/chats/dm/conversations` | List DM conversations |

### Friends

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/user/friends` | List friends |
| `GET` | `/api/user/friends/count` | Get friend count |
| `GET` | `/api/user/friends/:clerkId` | Get friend profile |
| `GET` | `/api/user/friends/:clerkId/dm` | Resolve DM with friend |
| `POST` | `/api/user/friends` | Send friend request |
| `GET` | `/api/user/friends/requests` | List pending requests |
| `PUT` | `/api/user/friends/requests/:id/accept` | Accept friend request |
| `PUT` | `/api/user/friends/requests/:id/decline` | Decline friend request |
| `DELETE` | `/api/user/friends/requests/:id` | Cancel outgoing request |
| `DELETE` | `/api/user/friends/:clerkId` | Remove friend |
| `GET` | `/api/user/friends/search?q=` | Search friends by username |

---

*Generated with Codebuff 🤖*
