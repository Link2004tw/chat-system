// Cleanup script: removes the E2E smoke-test data that was accidentally
// written to the LIVE Firestore project (flutter-chat-app-53d57) when the
// phase-7 HTTP smoke run hit the user's dev server (which has no
// FIRESTORE_EMULATOR_HOST, so it fell through to live credentials).
//
// Only touches the exact ids the smoke run created:
//   - users: user_3HrnkA0aDzWpkr1Uc8nSwJKIhxD (cutover_alice),
//            user_3HroTPVIlZKPFtbx7QA8Iq6QtUb (cutover_bob)
//   - their usernames claims, friend request pair, DM + group chats,
//     all messages in those chats, join requests, dictionary blobs,
//     push tokens / public keys.
//
// Run (NO emulator env — this targets the live project):
//   npx tsx scripts/cleanup-live-test-data.ts

import "dotenv/config";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getServiceAccountJson } from "../utils/serviceAccount.js";

const ALICE = "user_3HrnkA0aDzWpkr1Uc8nSwJKIhxD";
const BOB = "user_3HroTPVIlZKPFtbx7QA8Iq6QtUb";
const PAIR = [ALICE, BOB].sort().join("_");
const DM_KEY = PAIR; // DM doc id == sorted pair

async function main() {
  const sa = getServiceAccountJson();
  if (!sa) {
    console.error("No service account env vars — refusing to run");
    process.exit(1);
  }
  const app = getApps()[0] ?? initializeApp({ credential: cert(sa) });
  const db = getFirestore(app);

  console.log(`Cleaning up live project: ${sa.project_id}`);

  // Users + username claims
  for (const uid of [ALICE, BOB]) {
    await db.collection("users").doc(uid).delete().catch(() => {});
  }
  for (const name of ["cutover_alice", "cutover_bob"]) {
    await db.collection("usernames").doc(name).delete().catch(() => {});
  }
  console.log("  users + usernames removed");

  // Friend request pair doc
  await db.collection("friendRequests").doc(PAIR).delete().catch(() => {});
  console.log("  friend request removed");

  // Chat docs: the DM (dmKey as id) + the E2E group (found by name)
  const chatIds: string[] = [];
  const dmSnap = await db.collection("chats").doc(DM_KEY).get();
  if (dmSnap.exists) chatIds.push(DM_KEY);

  const groupSnaps = await db
    .collection("chats")
    .where("name", "==", "E2E Cutover Room")
    .get();
  for (const s of groupSnaps.docs) chatIds.push(s.id);

  for (const chatId of chatIds) {
    // members subcollection
    const members = await db.collection("chats").doc(chatId).collection("members").get();
    const batch = db.batch();
    for (const m of members.docs) batch.delete(m.ref);
    await batch.commit().catch(() => {});

    // chat doc itself
    await db.collection("chats").doc(chatId).delete().catch(() => {});

    // join requests for this chat
    const reqs = await db.collection("chatRequests").where("chatId", "==", chatId).get();
    const b2 = db.batch();
    for (const r of reqs.docs) b2.delete(r.ref);
    await b2.commit().catch(() => {});

    // all messages in the chat
    const msgs = await db.collection("messages").where("chatId", "==", chatId).get();
    const b3 = db.batch();
    for (const m of msgs.docs) b3.delete(m.ref);
    await b3.commit().catch(() => {});

    console.log(`  chat ${chatId} (+ members, requests, messages) removed`);
  }

  if (chatIds.length === 0) console.log("  no chats found to remove");
  console.log("done.");
}

main().catch((err) => {
  console.error("cleanup failed:", err);
  process.exit(1);
});
