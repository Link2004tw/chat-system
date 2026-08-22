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
import { requestsStore } from "../db/requests.store.js";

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

  // ── Blocks + the lazy DM lock (self-healing policy) ───────────────────

  // findDM is a read-only lookup: it must never create a DM.
  const carol = await usersStore.getOrCreateUserByClerkId("user_carol", { username: "carol" });
  const dave = await usersStore.getOrCreateUserByClerkId("user_dave", { username: "dave" });
  check(
    "findDM returns null when no DM exists",
    (await chatsStore.findDM(carol.userId, dave.userId)) === null,
  );

  const dm = await chatsStore.findDM(alice.userId, bob.userId);
  check("findDM returns the existing DM", dm !== null);

  if (dm) {
    // Friend pair again (both ways), policy reset open → sends allowed.
    await requestsStore.addFriendToUser(alice.userId, bob.userId);
    await requestsStore.addFriendToUser(bob.userId, alice.userId);
    await chatsStore.updateChatSendPolicy(dm._id, "everyone");
    const allowedFriends = await chatsStore.sendMessageDeniedReasonLive(dm._id, alice.userId);
    check("friends with open policy can send", allowedFriends === null, allowedFriends ?? "");

    // One block silences the DM at the gate…
    await usersStore.blockUser(bob.userId, alice.userId);
    const deniedBlocked = await chatsStore.sendMessageDeniedReasonLive(dm._id, alice.userId);
    check(
      "live gate denies DM send when blocked (either direction)",
      deniedBlocked !== null,
      deniedBlocked ?? "allowed",
    );

    // …and the lazy lock heals the stale "everyone" policy so every
    // client's UI locks too.
    const locked = await chatsStore.ensureDirectChatSendPolicy(dm);
    check("lazy lock fires for a blocked pair", locked === true);
    const afterLock = await chatsStore.getChatById(dm._id);
    check("lazy lock persisted (canSendMessages=admins)", afterLock?.canSendMessages === "admins");
    check(
      "lazy lock idempotent",
      (await chatsStore.ensureDirectChatSendPolicy(afterLock ?? dm)) === false,
    );
    check("locked chat now denies sends via policy", chatsStore.canSendMessage(afterLock ?? dm, alice.userId) === false);

    // Unblock + still friends → the pair is reconnected; the lazy lock no
    // longer considers them disconnected (route-level unblock resets the
    // policy and broadcasts room-update).
    await usersStore.unblockUser(bob.userId, alice.userId);
    const reconnected = await chatsStore.ensureDirectChatSendPolicy(afterLock ?? dm) === false;
    check("unblocked friends are considered connected", reconnected);

    // Cleanup so repeat runs start from the non-friend baseline.
    await requestsStore.removeFriendFromUser(alice.userId, bob.userId);
    await requestsStore.removeFriendFromUser(bob.userId, alice.userId);
    check(
      "cleanup: friendship removed both ways",
      !(await usersStore.isFriend(alice.userId, bob.userId)) &&
        !(await usersStore.isFriend(bob.userId, alice.userId)),
    );
  }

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
