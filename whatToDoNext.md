Perfect. Here’s a **clean, structured TODO list** you can paste directly back into your roadmap file.

---

# 📌 Remaining High-Priority TODO

---

## 1️⃣ Room Management

### 🔹 Rename Room

- [x] Add `PATCH /chats/:chatId` route
- [ ] Validate:
- [ ] User is `owner` or `admin`
- [ ] Name length & format

- [ ] Update chat name in DB
- [ ] Emit WS event:

```ts
type: "room_update";
chatId;
name;
actorId;
```

- [ ] Create system message:
  - `"Alice renamed the room to 'Backend Team'"`

- [ ] Update:
  - [ ] Chat sidebar in real time
  - [ ] Chat header in real time

---

### 🔹 Room Permission Control (Read-Only Mode)

- [ ] Add field to chat model:

```ts
canSendMessages: "everyone" | "admins";
```

- [ ] Default value: `"everyone"`

- [ ] Add route to update permissions
  - [ ] Only `owner` / `admin`
  - [ ] Validate input

- [ ] Update send message logic:
  - [ ] Block members if `admins` only
  - [ ] Return 403 if unauthorized

- [ ] Emit WS event:

```ts
type: "room_permission_update";
chatId;
canSendMessages;
actorId;
```

- [ ] Create system message:
  - `"Room is now read-only"`
  - `"Room is now open to everyone"`

- [ ] Disable message input on frontend if user lacks permission

---

## 2️⃣ Storage Cleaning (Cloudinary)

- [ ] Delete file from Cloudinary when:
  - [ ] Message is deleted
  - [ ] Chat is deleted

- [ ] Add safety check for shared files

- [ ] Implement background cleanup job (cron) for orphaned files

- [ ] Add logging for deletion failures

---

## 3️⃣ Audio Playback

- [ ] Render audio messages in chat

- [ ] Add play / pause

- [ ] Add seek support

- [ ] Add progress bar

- [ ] Ensure only one audio plays at a time

- [ ] Optional:
  - [ ] Waveform visualization

---

## 4️⃣ Video Playback

- [ ] Render video messages in chat

- [ ] Add play / pause

- [ ] Add seek support

- [ ] Inline preview

- [ ] Fullscreen support

- [ ] Optimize loading (lazy load videos)

---

# 🚀 Suggested Execution Order

1. Room Rename
2. Room Permission Control
3. Storage Cleaning
4. Audio Playback
5. Video Playback

---

If you want, I can also write a **“Phase 2 – Production Hardening”** TODO list (rate limiting, typing indicators optimization, presence improvements, etc.) so your project starts looking seriously senior-level.
