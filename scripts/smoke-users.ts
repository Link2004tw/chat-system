// Smoke test for the Firestore user store (phase 2 of the Mongo → Firestore
// migration). Requires the Firestore emulator on localhost:8080:
//
//   npx firebase emulators:start --only firestore --project demo-chat
//   npx tsx scripts/smoke-users.ts

process.env.FIRESTORE_EMULATOR_HOST ||= "localhost:8080";

import {
  getOrCreateUserByClerkId,
  getUserByClerkId,
  updateUserProfile,
} from "../db/users.store.js";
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

async function main() {
  // Reset state for repeatable runs.
  await firestore().recursiveDelete(firestore().collection("users"));
  await firestore().recursiveDelete(firestore().collection("usernames"));

  console.log("Creating users…");
  const alice = await getOrCreateUserByClerkId("user_alice", {
    email: "alice@example.com",
    username: "alice",
    profileImageUrl: "https://img/alice.png",
  });
  check("alice created with Clerk-ID doc", alice._id === "user_alice");
  check(
    "alice fields populated",
    alice.email === "alice@example.com" &&
      alice.username === "alice" &&
      alice.profileImageUrl === "https://img/alice.png" &&
      Array.isArray(alice.friends),
  );

  const aliceAgain = await getOrCreateUserByClerkId("user_alice", {
    email: "alice@example.com",
  });
  check("getOrCreate is idempotent", aliceAgain._id === alice._id && aliceAgain.username === "alice");

  const bob = await getOrCreateUserByClerkId("user_bob", {
    email: "bob@example.com",
    username: "alice", // taken → should get "alice1"
  });
  check("conflicting username gets a suffix", bob.username === "alice1", `got "${bob.username}"`);

  const carol = await getOrCreateUserByClerkId("user_carol", {
    email: "carol@example.com",
    username: "CAROL!" /* cleaned + lowered */,
  });
  check("username is normalized", carol.username === "carol_", `got "${carol.username}"`);

  console.log("Updating profiles…");
  const renamed = await updateUserProfile("user_alice", { username: "alice_final" });
  check("username renamed", renamed.username === "alice_final");
  const freed = await firestore().doc("usernames/alice").get();
  check("old username released", !freed.exists);
  const aliceDoc = await firestore().doc("usernames/alice_final").get();
  check("new username claimed by alice", aliceDoc.data()?.userId === "user_alice");

  let rejected = false;
  try {
    await updateUserProfile("user_bob", { username: "alice_final" });
  } catch {
    rejected = true;
  }
  check("cannot steal a taken username", rejected);

  const missing = await getUserByClerkId("user_nobody");
  check("unknown user returns null", missing === null);

  console.log(failures === 0 ? "\nAll smoke checks passed ✓" : `\n${failures} check(s) failed ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
