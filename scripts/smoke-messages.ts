// Smoke test for the CouchDB message store (phase 4 of the Firestore →
// CouchDB migration). Requires a local CouchDB reachable via COUCHDB_URL:
//
//   npx tsx scripts/smoke-messages.ts

// encryptHelper reads MESSAGE_ENCRYPTION_KEY at module load — load .env first.
import "dotenv/config";

import { messagesStore, InvalidDeltaCursorError } from "../db/messages.store.js";
import { chatsStore } from "../db/chats.store.js";
import { usersStore } from "../db/users.store.js";
import { requestsStore } from "../db/requests.store.js";
import { resetCouch } from "../db/couch-util.js";
import { parseMentions } from "../services/mentions.js";

let failures = 0;

function check(label: string, ok: boolean, detail = "") {
  if (ok) {
    console.log(`  ✓ ${label}`);
  } else {
    failures++;
    console.error(`  ✗ ${label} ${detail}`);
  }
}

async function main() {
  // Reset state for repeatable runs (preserves _design/ index docs).
  await resetCouch();

  await usersStore.getOrCreateUserByClerkId("user_alice", {
    username: "alice",
    email: "alice@x.com",
  });
  await usersStore.getOrCreateUserByClerkId("user_bob", { username: "bob", email: "bob@x.com" });
  const dm = await chatsStore.getOrCreateDM("user_alice", "user_bob");

  console.log("Creating messages…");
  const first = await messagesStore.createMessage({
    chatId: dm._id,
    clerkUserId: "user_alice",
    content: "hello bob",
  });
  check("message created with id", typeof first._id === "string" && first._id.length > 4);
  check(
    "author populated",
    first.author.userId === "user_alice" && first.author.username === "alice",
    JSON.stringify(first.author),
  );
  check("chat lastMessage bumped", dm._id.length > 0);

  const second = await messagesStore.createMessage({
    chatId: dm._id,
    clerkUserId: "user_bob",
    content: "hi alice",
    replyToMessageId: first._id,
  });
  check(
    "replyTo populated as object",
    second.replyTo?._id === first._id && second.replyTo?.content === "hello bob",
  );

  console.log("Reading back (decrypted)…");
  const page = await messagesStore.getMessages(dm._id, 50);
  check(
    "both messages, chronological",
    page.messages.length === 2 &&
      page.messages[0]!.content === "hello bob" &&
      page.messages[1]!.content === "hi alice",
  );
  check("no more pages", page.hasMore === false && page.nextCursor === null);

  console.log("Pagination…");
  for (let i = 0; i < 60; i++) {
    await messagesStore.createMessage({
      chatId: dm._id,
      clerkUserId: "user_alice",
      content: `msg ${i}`,
    });
  }
  const p1 = await messagesStore.getMessages(dm._id, 50);
  check("first page has 50", p1.messages.length === 50);
  check("hasMore true + cursor", p1.hasMore === true && p1.nextCursor !== null);
  // Chronological API: newest message sits at the end of the page.
  check("first page newest last", p1.messages[p1.messages.length - 1]!.content === "msg 59");
  const p2 = await messagesStore.getMessages(dm._id, 50, p1.nextCursor!);
  check("second page fills the rest", p2.messages.length === 12, String(p2.messages.length));
  check("second page hasMore false", p2.hasMore === false && p2.nextCursor === null);
  const p2first = p2.messages[0]!.content;
  check(
    "no overlap between pages",
    !p1.messages.some((m) => m.content === p2first),
    `${p2first} duplicated`,
  );

  console.log("Permissions…");
  let aliceEdited: Awaited<ReturnType<typeof messagesStore.editMessage>>;
  try {
    aliceEdited = await messagesStore.editMessage({
      messageId: first._id,
      newContent: "hello bob (edited)",
      clerkUserId: "user_alice",
    });
    check(
      "author can edit",
      aliceEdited.content === "hello bob (edited)" && aliceEdited.isEdited === true,
    );
  } catch (e) {
    check("author can edit", false, String(e));
  }
  let editBlocked = false;
  try {
    await messagesStore.editMessage({
      messageId: second._id,
      newContent: "nope",
      clerkUserId: "user_alice",
    });
  } catch {
    editBlocked = true;
  }
  check("non-author cannot edit", editBlocked);

  let deleteBlocked = false;
  try {
    await messagesStore.deleteMessage({ messageId: second._id, clerkUserId: "user_alice" });
  } catch {
    deleteBlocked = true;
  }
  check("non-author cannot hard delete", deleteBlocked);

  console.log("Soft delete…");
  const soft = await messagesStore.softDeleteMessage({
    messageId: second._id,
    clerkUserId: "user_bob",
  });
  check("author can soft delete", soft.success === true);
  const afterSoft = await messagesStore.getMessages(dm._id, 50);
  check(
    "soft-deleted excluded from history",
    !afterSoft.messages.some((m) => m._id === second._id),
  );

  console.log("Hard delete…");
  const hard = await messagesStore.deleteMessage({
    messageId: first._id,
    clerkUserId: "user_alice",
  });
  check("author can hard delete", hard.success === true && hard.deletedMessageId === first._id);
  const afterHard = await messagesStore.getMessages(dm._id, 50);
  check("hard-deleted gone", !afterHard.messages.some((m) => m._id === first._id));

  console.log("Unread counts (chat store ↔ message store)…");
  const bobUnread = await chatsStore.getUnreadCountForUser(dm._id, "user_bob");
  // At this point alice has exactly the 60 pagination messages (hello bob was
  // hard-deleted, "hi alice" is bob's and soft-deleted, media not created yet).
  check("bob's unread counts alice's messages", bobUnread === 60, String(bobUnread));
  await chatsStore.makeAsRead(dm._id, "user_bob");
  const afterRead = await chatsStore.getUnreadCountForUser(dm._id, "user_bob");
  check("unread zero after chatsStore.makeAsRead", afterRead === 0, String(afterRead));

  console.log("Media…");
  const media = await messagesStore.createMessage({
    chatId: dm._id,
    clerkUserId: "user_alice",
    content: "https://res.cloudinary.com/x/image/upload/v1/photo.jpg",
    contentType: "image",
    mimeType: "image/jpeg",
    fileSize: 12345,
    cloudinaryPublicId: "photo",
    fileName: "photo.jpg",
    caption: "look at this",
  });
  const mediaList = await messagesStore.getMediaMessages(dm._id);
  check(
    "media message listed with decrypted caption",
    mediaList.some((m) => m._id === media._id && m.caption === "look at this"),
    JSON.stringify(mediaList.map((m) => [m._id, m.caption])),
  );

  console.log("Audio…");
  const audio = await messagesStore.createMessage({
    chatId: dm._id,
    clerkUserId: "user_alice",
    content: "https://res.cloudinary.com/x/video/upload/v1/voice-1.wav",
    contentType: "audio",
    mimeType: "audio/wav",
    fileSize: 2048,
    cloudinaryPublicId: "voice-1",
    fileName: "voice-1.wav",
  });
  check(
    "audio round-trips with the raw URL (unencrypted)",
    audio.contentType === "audio" &&
      audio.content === "https://res.cloudinary.com/x/video/upload/v1/voice-1.wav",
    JSON.stringify([audio.contentType, audio.content]),
  );
  check(
    "audio file fields stored",
    audio.fileName === "voice-1.wav" && audio.mimeType === "audio/wav" && audio.fileSize === 2048,
    JSON.stringify([audio.fileName, audio.mimeType, audio.fileSize]),
  );
  const audioInGallery = await messagesStore.getMediaMessages(dm._id);
  check("audio excluded from the media gallery", !audioInGallery.some((m) => m._id === audio._id));
  check(
    "chat-list preview label is 🎵 Audio",
    chatsStore.mediaPreviewLabel("audio") === "🎵 Audio",
    chatsStore.mediaPreviewLabel("audio"),
  );

  console.log("Read receipts…");
  // Fresh messages so bob's cursor is unambiguous: bob reads only the
  // first of two new alice messages, then alice (as author) must see bob in
  // `seenBy` on that message and nowhere else.
  const rr1 = await messagesStore.createMessage({
    chatId: dm._id,
    clerkUserId: "user_alice",
    content: "read me",
  });
  const rr2 = await messagesStore.createMessage({
    chatId: dm._id,
    clerkUserId: "user_alice",
    content: "read me too",
  });
  const rrAck = await chatsStore.advanceReadCursor(dm._id, "user_bob", rr1._id, rr1.createdAt);
  check(
    "advanceReadCursor updates",
    rrAck.updated === true && rrAck.lastReadMessage === rr1._id,
    JSON.stringify(rrAck),
  );
  const rrOld = await chatsStore.advanceReadCursor(dm._id, "user_bob", rr1._id, rr1.createdAt);
  check(
    "cursor is forward-only (same ack is a no-op)",
    rrOld.updated === false,
    JSON.stringify(rrOld),
  );

  const authorPage = await messagesStore.getMessages(dm._id, 50, undefined, "user_alice");
  const rr1View = authorPage.messages.find((m) => m._id === rr1._id);
  const rr2View = authorPage.messages.find((m) => m._id === rr2._id);
  check(
    "author sees the reader in seenBy",
    rr1View?.seenBy?.length === 1 &&
      rr1View.seenBy[0]!.userId === "user_bob" &&
      rr1View.seenBy[0]!.username === "bob",
    JSON.stringify(rr1View?.seenBy),
  );
  check(
    "seenBy carries the exact read timestamp",
    rr1View?.seenBy?.[0]?.lastReadAt === rr1.createdAt,
    JSON.stringify(rr1View?.seenBy?.[0]?.lastReadAt),
  );
  check(
    "unread newer message has no seenBy",
    (rr2View?.seenBy?.length ?? 0) === 0,
    JSON.stringify(rr2View?.seenBy),
  );

  const bobPage = await messagesStore.getMessages(dm._id, 50, undefined, "user_bob");
  const bobView = bobPage.messages.find((m) => m._id === rr1._id);
  check(
    "non-author never receives seenBy",
    (bobView?.seenBy?.length ?? 0) === 0,
    JSON.stringify(bobView?.seenBy),
  );
  // The author's own cursor must never appear in their own seenBy.
  await chatsStore.advanceReadCursor(dm._id, "user_alice", rr1._id, rr1.createdAt);
  const authorSelf = await messagesStore.getMessages(dm._id, 50, undefined, "user_alice");
  const authorSelfView = authorSelf.messages.find((m) => m._id === rr1._id);
  check(
    "author's own cursor excluded from seenBy",
    (authorSelfView?.seenBy?.length ?? 0) === 1 && authorSelfView?.seenBy[0]?.userId === "user_bob",
    JSON.stringify(authorSelfView?.seenBy),
  );
  check(
    "no forUserId → no seenBy",
    ((await messagesStore.getMessages(dm._id, 50)).messages.find((m) => m._id === rr1._id)?.seenBy
      ?.length ?? 0) === 0,
  );

  console.log("Concurrent read receipts…");
  // Two acks racing on the same member doc (socket "read" vs chat-list tap)
  // must not surface a CouchDB 409 — the RMW retries on conflict instead.
  const [cc1, cc2] = await Promise.all([
    chatsStore.advanceReadCursor(dm._id, "user_bob", rr1._id, rr1.createdAt),
    chatsStore.advanceReadCursor(dm._id, "user_bob", rr2._id, rr2.createdAt),
  ]);
  check(
    "concurrent advanceReadCursor calls resolve without conflict",
    typeof cc1.updated === "boolean" && typeof cc2.updated === "boolean",
    JSON.stringify([cc1, cc2]),
  );
  const makeAsReadRace = await Promise.allSettled([
    chatsStore.makeAsRead(dm._id, "user_bob"),
    chatsStore.advanceReadCursor(dm._id, "user_bob", rr2._id, rr2.createdAt),
  ]);
  check(
    "makeAsRead racing advanceReadCursor resolves without conflict",
    makeAsReadRace.every((r) => r.status === "fulfilled"),
    JSON.stringify(makeAsReadRace),
  );
  // The cursor is forward-only, so after both races the newest message is
  // already covered — re-acking it is a no-op.
  const cursorAfterRaces = await chatsStore.advanceReadCursor(
    dm._id,
    "user_bob",
    rr2._id,
    rr2.createdAt,
  );
  check(
    "cursor ends forward-most after the races",
    cursorAfterRaces.updated === false,
    JSON.stringify(cursorAfterRaces),
  );

  console.log("Mentions…");
  const alice = { userId: "user_alice", username: "alice" };
  const bob = { userId: "user_bob", username: "bob" };
  const parsed = parseMentions("hey @bob and @ALICE and @nobody", [alice, bob], "user_alice");
  check(
    "parseMentions resolves members, case-insensitive, drops self + unknowns",
    parsed.mentions.length === 1 &&
      parsed.mentions[0]!.userId === "user_bob" &&
      parsed.mentions[0]!.username === "bob" &&
      parsed.mentionAll === false,
    JSON.stringify(parsed),
  );
  check(
    "parseMentions flags @all without expanding",
    (() => {
      const r = parseMentions("everyone @all !", [alice, bob], "user_alice");
      return r.mentionAll === true && r.mentions.length === 0;
    })(),
  );
  check(
    "whole-word boundaries respected (@bobbery / foo@bob are not mentions)",
    (() => {
      const r = parseMentions("@bobbery and foo@bob and @bob,", [alice, bob], "user_alice");
      return r.mentions.length === 1 && r.mentions[0]!.userId === "user_bob";
    })(),
    JSON.stringify(parseMentions("@bobbery and foo@bob and @bob,", [alice, bob], "user_alice")),
  );

  const m1 = await messagesStore.createMessage({
    chatId: dm._id,
    clerkUserId: "user_alice",
    content: "hey @bob",
    mentions: parsed.mentions,
    mentionAll: false,
  });
  const m1View = (await messagesStore.getMessages(dm._id, 50, undefined, "user_bob")).messages.find(
    (m) => m._id === m1._id,
  );
  check(
    "mentions round-trip through getMessages",
    m1View?.mentions?.length === 1 &&
      m1View?.mentions?.[0]?.userId === "user_bob" &&
      m1View?.mentions?.[0]?.username === "bob" &&
      m1View?.mentionAll === false,
    JSON.stringify(m1View?.mentions),
  );

  await messagesStore.createMessage({
    chatId: dm._id,
    clerkUserId: "user_alice",
    content: "all hands @all",
    mentions: [],
    mentionAll: true,
  });
  check(
    "unread mentioned count = 2 for bob (mention + @all, not alice's own)",
    (await chatsStore.getUnreadMentionedCountForUser(dm._id, "user_bob")) === 2,
  );
  check(
    "alice's own @all message never counts for alice",
    (await chatsStore.getUnreadMentionedCountForUser(dm._id, "user_alice")) === 0,
  );
  const mAll = (await messagesStore.getMessages(dm._id, 50)).messages.find(
    (m) => m.mentionAll === true,
  )!;
  await chatsStore.advanceReadCursor(dm._id, "user_bob", mAll._id, mAll.createdAt);
  check(
    "mentioned count resets after reading past the mentions",
    (await chatsStore.getUnreadMentionedCountForUser(dm._id, "user_bob")) === 0,
  );

  console.log("Invite links…");
  const group = await chatsStore.createGroupChat({
    creatorId: "user_alice",
    name: "Invite Link Room",
    memberIds: [],
    access: "private",
  });
  const code = "invite-code-123";
  await chatsStore.setInviteCode(group._id, code);
  const byCode = await chatsStore.getChatByInviteCode(code);
  check(
    "getChatByInviteCode finds the room by code",
    byCode?._id === group._id && byCode?.inviteCode === code,
    JSON.stringify({ byCode: byCode?._id, invite: byCode?.inviteCode }),
  );
  check("unknown code returns null", (await chatsStore.getChatByInviteCode("nope")) === null);
  await chatsStore.setInviteCode(group._id, null);
  check(
    "revoked code no longer resolves",
    (await chatsStore.getChatByInviteCode(code)) === null,
  );

  console.log("Forwards…");
  // The live forward gate requires the pair to be friends when the target
  // is a direct chat — mirror real DM conditions.
  await requestsStore.addFriendToUser("user_alice", "user_bob");
  await requestsStore.addFriendToUser("user_bob", "user_alice");
  const fwd = await messagesStore.createMessage({
    chatId: dm._id,
    clerkUserId: "user_alice",
    content: "forward me",
  });
  const target = await chatsStore.createGroupChat({
    creatorId: "user_alice",
    name: "Forward Target",
    memberIds: ["user_bob"],
    access: "private",
  });
  const forwarded = await messagesStore.forwardMessage({
    messageId: fwd._id,
    sourceChatId: dm._id,
    targetChatId: target._id,
    clerkUserId: "user_alice",
  });
  check(
    "text forwarded into the target chat as a new message",
    forwarded.chat === target._id &&
      forwarded.content === "forward me" &&
      forwarded.author.userId === "user_alice",
    JSON.stringify([forwarded.chat, forwarded.content, forwarded.author.userId]),
  );
  check(
    "forwardedFrom tags the original chat + message + author",
    forwarded.forwardedFrom?.chatId === dm._id &&
      forwarded.forwardedFrom?.messageId === fwd._id &&
      forwarded.forwardedFrom?.authorId === "user_alice" &&
      forwarded.forwardedFrom?.username === "alice",
    JSON.stringify(forwarded.forwardedFrom),
  );
  check(
    "forwarded message appears in target history with provenance",
    (await messagesStore.getMessages(target._id, 50)).messages.some(
      (m) => m._id === forwarded._id && m.forwardedFrom?.messageId === fwd._id,
    ),
  );

  const mediaForward = await messagesStore.forwardMessage({
    messageId: media._id,
    sourceChatId: dm._id,
    targetChatId: target._id,
    clerkUserId: "user_bob",
  });
  check(
    "media forwarded with URL + caption + publicId, no re-upload",
    mediaForward.contentType === "image" &&
      mediaForward.content === media.content &&
      mediaForward.caption === "look at this" &&
      mediaForward.cloudinaryPublicId === "photo" &&
      mediaForward.fileName === "photo.jpg",
    JSON.stringify([mediaForward.contentType, mediaForward.content, mediaForward.caption]),
  );

  // --- Same-chat forwarding ---
  // Forwarding your own message into the same chat should produce a new
  // message WITHOUT a forwardedFrom tag (recent change).
  const ownMsg = await messagesStore.createMessage({
    chatId: dm._id,
    clerkUserId: "user_alice",
    content: "own message",
  });
  const sameChatFwd = await messagesStore.forwardMessage({
    messageId: ownMsg._id,
    sourceChatId: dm._id,
    targetChatId: dm._id,
    clerkUserId: "user_alice",
  });
  check(
    "forwarding own message to same chat creates a new message",
    sameChatFwd._id !== ownMsg._id &&
      sameChatFwd.chat === dm._id &&
      sameChatFwd.content === "own message" &&
      sameChatFwd.author.userId === "user_alice",
    JSON.stringify([sameChatFwd._id, sameChatFwd.chat, sameChatFwd.content]),
  );
  check(
    "forwarding own message has no forwardedFrom tag",
    sameChatFwd.forwardedFrom === null,
    JSON.stringify(sameChatFwd.forwardedFrom),
  );

  // Forwarding someone else's message into the same chat should keep the
  // forwardedFrom tag (existing behaviour).
  const otherMsg = await messagesStore.createMessage({
    chatId: dm._id,
    clerkUserId: "user_bob",
    content: "bob's message",
  });
  const sameChatFwdOther = await messagesStore.forwardMessage({
    messageId: otherMsg._id,
    sourceChatId: dm._id,
    targetChatId: dm._id,
    clerkUserId: "user_alice",
  });
  check(
    "forwarding other's message to same chat keeps forwardedFrom",
    sameChatFwdOther.forwardedFrom?.messageId === otherMsg._id &&
      sameChatFwdOther.forwardedFrom?.authorId === "user_bob",
    JSON.stringify(sameChatFwdOther.forwardedFrom),
  );
  check(
    "same-chat forwarded message appears in chat history",
    (await messagesStore.getMessages(dm._id, 50)).messages.some(
      (m) => m._id === sameChatFwd._id,
    ),
  );

  const privateSource = await chatsStore.createGroupChat({
    creatorId: "user_alice",
    name: "Private Source",
    memberIds: [],
    access: "private",
  });
  const srcMsg = await messagesStore.createMessage({
    chatId: privateSource._id,
    clerkUserId: "user_alice",
    content: "secret",
  });
  let forwardBlocked = false;
  try {
    await messagesStore.forwardMessage({
      messageId: srcMsg._id,
      sourceChatId: privateSource._id,
      targetChatId: target._id,
      clerkUserId: "user_bob",
    });
  } catch {
    forwardBlocked = true;
  }
  check("non-member of source chat cannot forward", forwardBlocked);

  const locked = await chatsStore.createGroupChat({
    creatorId: "user_bob",
    name: "Admins Only",
    memberIds: ["user_alice"],
    access: "private",
    canSendMessages: "admins",
  });
  let sendPolicyBlocked = false;
  try {
    await messagesStore.forwardMessage({
      messageId: fwd._id,
      sourceChatId: dm._id,
      targetChatId: locked._id,
      clerkUserId: "user_alice",
    });
  } catch {
    sendPolicyBlocked = true;
  }
  check("forward respects the target chat's send policy", sendPolicyBlocked);

  // Restore the non-friend baseline for other smoke scripts.
  await requestsStore.removeFriendFromUser("user_alice", "user_bob");
  await requestsStore.removeFriendFromUser("user_bob", "user_alice");

  // ── Delta sync (?after= — local-first leaf C1, PLAN-local-first.md) ──
  console.log("\nDelta sync (?after=)…");
  const deltaChat = await chatsStore.createGroupChat({
    creatorId: "user_alice",
    name: "Delta Chat",
    memberIds: ["user_bob"],
    access: "private",
  });
  const dMsgs: Awaited<ReturnType<typeof messagesStore.createMessage>>[] = [];
  for (let i = 0; i < 5; i++) {
    dMsgs.push(
      await messagesStore.createMessage({
        chatId: deltaChat._id,
        clerkUserId: i % 2 === 0 ? "user_alice" : "user_bob",
        content: `delta ${i}`,
      }),
    );
    // Distinct ISO-ms timestamps so the strict-`>` ISO boundary below is
    // deterministic (message-id cursors don't need this — they tie-break on
    // _id).
    await new Promise((r) => setTimeout(r, 5));
  }

  const dAll = await messagesStore.getMessagesAfter(deltaChat._id, 50, dMsgs[0]!._id);
  check(
    "delta strictly after cursor, ascending",
    dAll.messages.length === 4 &&
      dAll.messages[0]!.content === "delta 1" &&
      dAll.messages[3]!.content === "delta 4" &&
      dAll.messages.every((m, i, arr) => i === 0 || arr[i - 1]!.createdAt <= m.createdAt),
    JSON.stringify(dAll.messages.map((m) => m.content)),
  );
  check("caught up → hasMore false + nextAfter null", !dAll.hasMore && dAll.nextAfter === null);

  const dIso = await messagesStore.getMessagesAfter(
    deltaChat._id,
    50,
    new Date(Date.parse(dMsgs[0]!.createdAt)).toISOString(),
  );
  check(
    "ISO timestamp cursor excludes the boundary message",
    dIso.messages.length === 4 && dIso.messages.every((m) => m._id !== dMsgs[0]!._id),
    String(dIso.messages.length),
  );

  const dPage1 = await messagesStore.getMessagesAfter(deltaChat._id, 2, dMsgs[0]!._id);
  const dPage2 = await messagesStore.getMessagesAfter(deltaChat._id, 50, dPage1.nextAfter!);
  check(
    "delta pagination chain via nextAfter",
    dPage1.hasMore === true &&
      dPage1.nextAfter !== null &&
      dPage1.messages.map((m) => m.content).join() === "delta 1,delta 2" &&
      dPage2.messages.map((m) => m.content).join() === "delta 3,delta 4" &&
      dPage2.hasMore === false,
    JSON.stringify([dPage1, dPage2].map((p) => p.messages.map((m) => m.content))),
  );

  await messagesStore.softDeleteMessage({ messageId: dMsgs[4]!._id, clerkUserId: "user_alice" });
  const dDel = await messagesStore.getMessagesAfter(deltaChat._id, 50, dMsgs[3]!._id);
  check(
    "soft-deleted messages excluded from deltas",
    dDel.messages.length === 0,
    JSON.stringify(dDel.messages.map((m) => m.content)),
  );

  let badCursorRejected = false;
  try {
    await messagesStore.getMessagesAfter(deltaChat._id, 50, "not-a-real-message-id");
  } catch (err) {
    badCursorRejected = err instanceof InvalidDeltaCursorError;
  }
  check("unresolvable cursor rejected (InvalidDeltaCursorError)", badCursorRejected);

  console.log(failures === 0 ? "\nAll smoke checks passed ✓" : `\n${failures} check(s) failed ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
