// Smoke test for the blocked-users feature (chat-system-spec.md §14).
// Exercises the store-level block/unblock/isBlocked contract plus the
// schema's legacy-doc default. Route-level enforcement (DM start / friend
// request / invite / profile 404) is wired directly to these primitives.
//
//   npx tsx scripts/smoke-blocks.ts
//
// ⚠️ Creates/updates `user_alice` / `user_bob` docs — run against a
// throwaway CouchDB like the other smoke-* scripts.

import "dotenv/config";
import { usersStore } from "../db/users.store.js";
import { chatsStore } from "../db/chats.store.js";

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
  const alice = await usersStore.getOrCreateUserByClerkId("user_alice", { username: "alice" });
  const bob = await usersStore.getOrCreateUserByClerkId("user_bob", { username: "bob" });

  // Baseline: nobody blocked anybody.
  await usersStore.unblockUser(alice.userId, bob.userId);
  await usersStore.unblockUser(bob.userId, alice.userId);
  check(
    "baseline: no blocks either way",
    !(await usersStore.isBlocked(alice.userId, bob.userId)) &&
      !(await usersStore.isBlocked(bob.userId, alice.userId)),
  );

  // Alice blocks Bob.
  await usersStore.blockUser(alice.userId, bob.userId);
  check("alice blocks bob → isBlocked(alice,bob)", await usersStore.isBlocked(alice.userId, bob.userId));
  check("one-way: isBlocked(bob,alice) still false", !(await usersStore.isBlocked(bob.userId, alice.userId)));
  check("blocked list contains bob", (await usersStore.getBlockedIds(alice.userId)).includes(bob.userId));

  // Blocking is idempotent.
  await usersStore.blockUser(alice.userId, bob.userId);
  const list = await usersStore.getBlockedIds(alice.userId);
  check("idempotent block (no duplicates)", list.filter((id) => id === bob.userId).length === 1);

  // Cannot block yourself.
  let selfRejected = false;
  try {
    await usersStore.blockUser(alice.userId, alice.userId);
  } catch {
    selfRejected = true;
  }
  check("blocking yourself is rejected", selfRejected);

  // Unblocking removes and is idempotent.
  await usersStore.unblockUser(alice.userId, bob.userId);
  await usersStore.unblockUser(alice.userId, bob.userId);
  check(
    "unblock clears + idempotent",
    !(await usersStore.isBlocked(alice.userId, bob.userId)),
  );

  // Legacy-doc default: a user created before the field existed parses with
  // an empty blocked array (schema .default([])).
  const fresh = await usersStore.getOrCreateUserByClerkId("rl-test-legacy-user");
  check("legacy/new doc defaults to empty blocked list", Array.isArray(fresh.blocked) && fresh.blocked.length === 0);

  // Live send gate: non-friends can't write into a DM even when membership
  // and policy would otherwise allow it (fresh-state defense-in-depth).
  const dmKey = [alice.userId, bob.userId].sort().join("_");
  await chatsStore.getOrCreateDMIds(alice.userId, bob.userId);
  await chatsStore.updateChatSendPolicy(dmKey, "everyone");
  const deniedNonFriend = await chatsStore.sendMessageDeniedReasonLive(dmKey, alice.userId);
  check(
    "live gate denies DM send between non-friends",
    deniedNonFriend !== null,
    deniedNonFriend ?? "allowed",
  );

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nAll blocked-users checks passed ✓");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
