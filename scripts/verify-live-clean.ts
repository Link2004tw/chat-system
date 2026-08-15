import "dotenv/config";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getServiceAccountJson } from "../utils/serviceAccount.js";

const alice = "user_3HrnkA0aDzWpkr1Uc8nSwJKIhxD";
const bob = "user_3HroTPVIlZKPFtbx7QA8Iq6QtUb";

const sa = getServiceAccountJson()!;
const app = getApps()[0] ?? initializeApp({ credential: cert(sa) });
const db = getFirestore(app);

const dmKey = [alice, bob].sort().join("_");

const dm = await db.collection("chats").doc(dmKey).get();
console.log("DM chat exists:", dm.exists);

// Users were deleted directly; confirm their docs are gone.
const ua = await db.collection("users").doc(alice).get();
const ub = await db.collection("users").doc(bob).get();
console.log("alice user doc exists:", ua.exists);
console.log("bob user doc exists:", ub.exists);

const usernames = await db.collection("usernames").get();
console.log(
  "usernames claims for cutover_*:",
  usernames.docs.filter((d) => d.id.startsWith("cutover_")).length,
);

const fr = await db.collection("friendRequests").doc(dmKey).get();
console.log("friend request pair exists:", fr.exists);

// Group chat "E2E Cutover Room" was deleted by cleanup; confirm no chat
// with that name remains (name queries work without composite indexes).
const group = await db
  .collection("chats")
  .where("name", "==", "E2E Cutover Room")
  .get();
console.log("E2E group chats left:", group.size);

process.exit(0);
