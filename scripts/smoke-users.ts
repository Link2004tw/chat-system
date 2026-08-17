// Smoke test for the CouchDB user store (phase 2 of the Firestore → CouchDB
// migration). Requires a local CouchDB reachable via COUCHDB_URL:
//
//   npx tsx scripts/smoke-users.ts

import "dotenv/config";
import { usersStore } from "../db/users.store.js";
import { couch } from "../db/couch.js";
import { resetCouch } from "../db/couch-util.js";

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

  console.log("Creating users…");
  const alice = await usersStore.getOrCreateUserByClerkId("user_alice", {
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

  const aliceAgain = await usersStore.getOrCreateUserByClerkId("user_alice", {
    email: "alice@example.com",
  });
  check(
    "getOrCreate is idempotent",
    aliceAgain._id === alice._id && aliceAgain.username === "alice",
  );

  const bob = await usersStore.getOrCreateUserByClerkId("user_bob", {
    email: "bob@example.com",
    username: "alice", // taken → should get "alice1"
  });
  check("conflicting username gets a suffix", bob.username === "alice1", `got "${bob.username}"`);

  const carol = await usersStore.getOrCreateUserByClerkId("user_carol", {
    email: "carol@example.com",
    username: "CAROL!" /* cleaned + lowered */,
  });
  check("username is normalized", carol.username === "carol_", `got "${carol.username}"`);

  console.log("Updating profiles…");
  const renamed = await usersStore.updateUserProfile("user_alice", { username: "alice_final" });
  check("username renamed", renamed.username === "alice_final");

  const freed = await couch()
    .db.use("chat_usernames")
    .get("alice")
    .catch(() => null);
  check("old username released", freed === null);
  const aliceClaim = (await couch()
    .db.use("chat_usernames")
    .get("alice_final")
    .catch(() => null)) as {
    userId?: string;
  } | null;
  check("new username claimed by alice", aliceClaim?.userId === "user_alice");

  let rejected = false;
  try {
    await usersStore.updateUserProfile("user_bob", { username: "alice_final" });
  } catch {
    rejected = true;
  }
  check("cannot steal a taken username", rejected);

  const missing = await usersStore.getUserByClerkId("user_nobody");
  check("unknown user returns null", missing === null);

  console.log(failures === 0 ? "\nAll smoke checks passed ✓" : `\n${failures} check(s) failed ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
