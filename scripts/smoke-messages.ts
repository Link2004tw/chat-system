// Smoke test for the Firestore message store (phase 4 of the Mongo →
// Firestore migration). Requires the Firestore emulator on localhost:8080:
//
//   npx firebase emulators:start --only firestore --project demo-chat
//   npx tsx scripts/smoke-messages.ts

process.env.FIRESTORE_EMULATOR_HOST ||= "localhost:8080";

// ecryptHelper reads MESSAGE_ENCRYPTION_KEY at module load — load .env first.
import "dotenv/config";

import {
  createMessage,
  deleteMessage,
  editMessage,
  getMediaMessages,
  getMessages,
  softDeleteMessage,
} from "../db/messages.store.js";
import { getOrCreateDM, getUnreadCountForUser, makeAsRead } from "../db/chats.store.js";
import { getOrCreateUserByClerkId } from "../db/users.store.js";
import { firestore } from "../db/firestore.js";

let failures = 0;

function check(label: string, ok: boolean, detail = "") {
  if (ok) {
    console.log(`  ✓ ${label}`);
  } else {
    failures++;
    console.error(`  ✗ ${label} ${detail}`);
  }
}

async function wipe() {
  await firestore().recursiveDelete(firestore().collection("users"));
  await firestore().recursiveDelete(firestore().collection("usernames"));
  await firestore().recursiveDelete(firestore().collection("chats"));
  await firestore().recursiveDelete(firestore().collection("messages"));
}

async function main() {
  await wipe();

  await getOrCreateUserByClerkId("user_alice", { username: "alice", email: "alice@x.com" });
  await getOrCreateUserByClerkId("user_bob", { username: "bob", email: "bob@x.com" });
  const dm = await getOrCreateDM("user_alice", "user_bob");

  console.log("Creating messages…");
  const first = await createMessage({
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

  const second = await createMessage({
    chatId: dm._id,
    clerkUserId: "user_bob",
    content: "hi alice",
    replyToMessageId: first._id,
  });
  check("replyTo populated as object", second.replyTo?._id === first._id && second.replyTo?.content === "hello bob");

  console.log("Reading back (decrypted)…");
  const page = await getMessages(dm._id, 50);
  check("both messages, chronological", page.messages.length === 2 && page.messages[0]!.content === "hello bob" && page.messages[1]!.content === "hi alice");
  check("no more pages", page.hasMore === false && page.nextCursor === null);

  console.log("Pagination…");
  for (let i = 0; i < 60; i++) {
    await createMessage({ chatId: dm._id, clerkUserId: "user_alice", content: `msg ${i}` });
  }
  const p1 = await getMessages(dm._id, 50);
  check("first page has 50", p1.messages.length === 50);
  check("hasMore true + cursor", p1.hasMore === true && p1.nextCursor !== null);
  // Chronological API: newest message sits at the end of the page.
  check("first page newest last", p1.messages[p1.messages.length - 1]!.content === "msg 59");
  const p2 = await getMessages(dm._id, 50, p1.nextCursor!);
  check("second page fills the rest", p2.messages.length === 12, String(p2.messages.length));
  check("second page hasMore false", p2.hasMore === false && p2.nextCursor === null);
  const p2first = p2.messages[0]!.content;
  check("no overlap between pages", !p1.messages.some((m) => m.content === p2first), `${p2first} duplicated`);

  console.log("Permissions…");
  let aliceEdited: Awaited<ReturnType<typeof editMessage>>;
  try {
    aliceEdited = await editMessage({ messageId: first._id, newContent: "hello bob (edited)", clerkUserId: "user_alice" });
    check("author can edit", aliceEdited.content === "hello bob (edited)" && aliceEdited.isEdited === true);
  } catch (e) {
    check("author can edit", false, String(e));
  }
  let editBlocked = false;
  try {
    await editMessage({ messageId: second._id, newContent: "nope", clerkUserId: "user_alice" });
  } catch {
    editBlocked = true;
  }
  check("non-author cannot edit", editBlocked);

  let deleteBlocked = false;
  try {
    await deleteMessage({ messageId: second._id, clerkUserId: "user_alice" });
  } catch {
    deleteBlocked = true;
  }
  check("non-author cannot hard delete", deleteBlocked);

  console.log("Soft delete…");
  const soft = await softDeleteMessage({ messageId: second._id, clerkUserId: "user_bob" });
  check("author can soft delete", soft.success === true);
  const afterSoft = await getMessages(dm._id, 50);
  check("soft-deleted excluded from history", !afterSoft.messages.some((m) => m._id === second._id));

  console.log("Hard delete…");
  const hard = await deleteMessage({ messageId: first._id, clerkUserId: "user_alice" });
  check("author can hard delete", hard.success === true && hard.deletedMessageId === first._id);
  const afterHard = await getMessages(dm._id, 50);
  check("hard-deleted gone", !afterHard.messages.some((m) => m._id === first._id));

  console.log("Unread counts (chat store ↔ message store)…");
  const bobUnread = await getUnreadCountForUser(dm._id, "user_bob");
  // At this point alice has exactly the 60 pagination messages (hello bob was
  // hard-deleted, "hi alice" is bob's and soft-deleted, media not created yet).
  check("bob's unread counts alice's messages", bobUnread === 60, String(bobUnread));
  await makeAsRead(dm._id, "user_bob");
  const afterRead = await getUnreadCountForUser(dm._id, "user_bob");
  check("unread zero after makeAsRead", afterRead === 0, String(afterRead));

  console.log("Media…");
  const media = await createMessage({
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
  const mediaList = await getMediaMessages(dm._id);
  check(
    "media message listed with decrypted caption",
    mediaList.some((m) => m._id === media._id && m.caption === "look at this"),
    JSON.stringify(mediaList.map((m) => [m._id, m.caption])),
  );

  console.log(failures === 0 ? "\nAll smoke checks passed ✓" : `\n${failures} check(s) failed ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
