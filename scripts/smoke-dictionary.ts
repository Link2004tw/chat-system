// Smoke test for the CouchDB dictionary store + push-token / device-key
// storage (phase 6 of the Firestore → CouchDB migration). Requires a local
// CouchDB reachable via COUCHDB_URL:
//
//   npx tsx scripts/smoke-dictionary.ts

import "dotenv/config";

import { dictionaryStore, type DictionaryContext } from "../db/dictionary.store.js";
import { usersStore } from "../db/users.store.js";
import { chatsStore } from "../db/chats.store.js";
import { couch } from "../db/couch.js";
import { resetCouch } from "../db/couch-util.js";

type LegacyPayload = Extract<DictionaryContext["dictionary"], { wraps: unknown }>;

let failures = 0;

function check(label: string, ok: boolean, detail = "") {
  if (ok) {
    console.log(`  ✓ ${label}`);
  } else {
    failures++;
    console.error(`  ✗ ${label} ${detail}`);
  }
}

async function expectError(label: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    check(label, false, "no error thrown");
  } catch {
    check(label, true);
  }
}

/** Like expectError, but also asserts the thrown error's class name. */
async function expectErrorType(
  label: string,
  errorName: string,
  fn: () => Promise<unknown>,
) {
  try {
    await fn();
    check(label, false, "no error thrown");
  } catch (err) {
    check(label, (err as Error)?.name === errorName, String(err));
  }
}

function payload(version: number, ciphertext = "abc"): LegacyPayload {
  return {
    ciphertext,
    iv: "iv1",
    authTag: "tag1",
    version,
    wraps: [bobWrap()],
  };
}

/** A wrap for bob at his CURRENT registered key version (coverage-valid). */
function bobWrap(): LegacyPayload["wraps"][number] {
  return {
    userId: "user_bob",
    // usersStore is read fresh in main(); kept in sync via setBobVersion().
    deviceKeyVersion: currentBobVersion,
    encKey: "wrapkey",
    iv: "wiv",
    authTag: "wtag",
    wrapPub: "wpub",
  };
}

/** A minimal passphrase-locked ("locked-v1") payload. */
function lockedPayload(version: number, ciphertext = "locked"): any {
  return {
    ciphertext,
    iv: "liv",
    authTag: "ltag",
    version,
    format: "locked-v1",
    kdf: { alg: "pbkdf2-sha256", salt: "c2FsdHNhbHRzYWx0c2FsdA==", iterations: 600000 },
  };
}

let currentBobVersion = 0;
function setBobVersion(v: number) {
  currentBobVersion = v;
}

async function main() {
  // Reset state for repeatable runs (preserves _design/ index docs).
  await resetCouch();

  await usersStore.getOrCreateUserByClerkId("user_alice", { username: "alice" });
  await usersStore.getOrCreateUserByClerkId("user_bob", { username: "bob" });
  await usersStore.getOrCreateUserByClerkId("user_carol", { username: "carol" });
  const chat = await chatsStore.createGroupChat({
    creatorId: "user_alice",
    name: "Crypto",
    memberIds: ["user_bob"],
    access: "protected",
  });

  console.log("Device keys…");
  const v1 = await usersStore.registerEncPublicKey("user_bob", "bobpubkey");
  check("public key version bumps to 1", v1 === 1, String(v1));
  setBobVersion(1);
  const bob = await usersStore.getUserByClerkId("user_bob");
  check("public key stored", bob?.encPublicKey === "bobpubkey");
  const v2 = await usersStore.registerEncPublicKey("user_bob", "bobpubkey2");
  check("re-register bumps to 2", v2 === 2, String(v2));
  setBobVersion(2);

  console.log("Push tokens…");
  await usersStore.registerPushToken("user_alice", "tokA");
  await usersStore.registerPushToken("user_bob", "tokB");
  await usersStore.registerPushToken("user_carol", "tokC");
  const tokens = await usersStore.getPushTokens([
    "user_alice",
    "user_bob",
    "user_carol",
    "user_nobody",
  ]);
  check(
    "push tokens resolved (unknown skipped)",
    tokens.length === 3 && tokens.includes("tokA") && tokens.includes("tokC"),
    tokens.join(","),
  );
  await usersStore.registerPushToken("user_alice", "tokA2");
  const tokens2 = await usersStore.getPushTokens(["user_alice"]);
  check("token replaced", tokens2.length === 1 && tokens2[0] === "tokA2");
  const users = await usersStore.getUsersByClerkIds(["user_alice", "user_carol"]);
  check("batch user lookup", users.length === 2 && users.some((u) => u.username === "carol"));

  console.log("Dictionary…");
  const none = await dictionaryStore.getDictionary(chat._id, "user_alice");
  check("no dictionary yet → null", none.dictionary === null);
  check(
    "participants carry per-device keys",
    none.participants.length === 1 &&
      none.participants[0]?.userId === "user_bob" &&
      none.participants[0]?.deviceId === "default" &&
      none.participants[0]?.encPublicKey === "bobpubkey2",
  );

  const saved = await dictionaryStore.saveDictionary(chat._id, "user_alice", payload(1));
  check("save v1 ok", saved.version === 1);
  const after = await dictionaryStore.getDictionary(chat._id, "user_bob");
  check(
    "dictionary round-trips",
    after.dictionary?.version === 1 &&
      after.dictionary?.ciphertext === "abc" &&
      after.dictionary?.wraps.length === 1,
  );
  await expectError("same version rejected", () =>
    dictionaryStore.saveDictionary(chat._id, "user_alice", payload(1)),
  );
  await expectError("older version rejected", () =>
    dictionaryStore.saveDictionary(chat._id, "user_alice", payload(0)),
  );
  const saved2 = await dictionaryStore.saveDictionary(chat._id, "user_bob", payload(2, "newblob"));
  check("member can save newer version", saved2.version === 2);

  console.log("Wrap coverage…");
  // alice has no registered key → needs no wrap; bob's wrap must exist at
  // his current device-key version. Violations are coverage errors
  // (HTTP 422) — distinct from version conflicts (409) so clients don't
  // merge-retry into the same wall.
  await expectErrorType(
    "stale wrap version rejected as coverage error",
    "DictionaryCoverageError",
    async () => {
      const p = payload(3);
      p.wraps[0]!.deviceKeyVersion = currentBobVersion - 1;
      await dictionaryStore.saveDictionary(chat._id, "user_alice", p);
    },
  );
  await expectErrorType(
    "missing wrap rejected as coverage error",
    "DictionaryCoverageError",
    async () => {
      const p = payload(3);
      p.wraps = [];
      await dictionaryStore.saveDictionary(chat._id, "user_alice", p);
    },
  );
  const covered = await dictionaryStore.saveDictionary(
    chat._id,
    "user_alice",
    payload(4, "covered"),
  );
  check("full coverage saves fine (keyless members exempt)", covered.version === 4);

  console.log("Per-device keys…");
  // Registering one device hides the legacy key from coverage — every
  // registered device slot must be wrapped individually.
  const vPhone = await usersStore.registerDeviceKey("user_bob", "bob-phone", "bobpubkey3");
  check("device registration starts at version 1", vPhone === 1, String(vPhone));
  const devices = await usersStore.getUserDevices("user_bob");
  check(
    "device slots replace the legacy key",
    devices.length === 1 && devices[0]!.deviceId === "bob-phone",
    JSON.stringify(devices),
  );
  await expectErrorType(
    "missing device wrap rejected as coverage error",
    "DictionaryCoverageError",
    () => dictionaryStore.saveDictionary(chat._id, "user_alice", payload(5)),
  );
  const perDevice = payload(5);
  perDevice.wraps.push({
    userId: "user_bob",
    deviceId: "bob-phone",
    deviceKeyVersion: vPhone,
    encKey: "wrapkey2",
    iv: "wiv",
    authTag: "wtag",
    wrapPub: "wpub",
  });
  const savedPerDevice = await dictionaryStore.saveDictionary(chat._id, "user_alice", perDevice);
  check("per-device coverage saves", savedPerDevice.version === 5);
  const reRead = await dictionaryStore.getDictionary(chat._id, "user_bob");
  check(
    "deviceId round-trips on wraps",
    reRead.dictionary?.wraps.some((w) => w.deviceId === "bob-phone") === true,
    JSON.stringify(reRead.dictionary?.wraps),
  );

  await expectError("stale-version conflict is a DictionaryVersionConflictError", () =>
    dictionaryStore.saveDictionary(chat._id, "user_alice", payload(2)),
  );
  await expectError("non-member cannot save", () =>
    dictionaryStore.saveDictionary(chat._id, "user_carol", payload(3)),
  );
  await expectError("non-member cannot read", () =>
    dictionaryStore.getDictionary(chat._id, "user_carol"),
  );
  await expectError("oversize blob rejected", () =>
    dictionaryStore.saveDictionary(chat._id, "user_alice", payload(3, "x".repeat(64 * 1024 + 1))),
  );

  console.log("Legacy migration…");
  // Pre-registry world: user has only the single legacy key, and the stored
  // wrap carries no deviceId.
  await usersStore.getOrCreateUserByClerkId("user_dave", { username: "dave" });
  const chatD = await chatsStore.createGroupChat({
    creatorId: "user_dave",
    name: "Migrate",
    memberIds: [],
    access: "public",
  });
  const daveLegacyVersion = await usersStore.registerEncPublicKey("user_dave", "davepub");
  check("dave legacy key at v1", daveLegacyVersion === 1, String(daveLegacyVersion));
  const legacyWrap = {
    userId: "user_dave",
    deviceKeyVersion: daveLegacyVersion,
    encKey: "wk",
    iv: "wi",
    authTag: "wt",
    wrapPub: "wp",
  };
  const legacySaved = await dictionaryStore.saveDictionary(chatD._id, "user_dave", {
    ciphertext: "mig",
    iv: "iv1",
    authTag: "tag1",
    version: 1,
    wraps: [legacyWrap],
  });
  check("pre-registry save ok (default slot)", legacySaved.version === 1);

  // Upgrading: dave's device registers its own slot with THE SAME public
  // key → must adopt the legacy version, not start over at 1. Get the
  // legacy key to v3 (via a temporary different key and back) so adoption
  // provably copies the version instead of coinciding with a fresh slot.
  await usersStore.registerEncPublicKey("user_dave", "dave-tmp"); // v2 (different key)
  const daveLegacyV3 = await usersStore.registerEncPublicKey("user_dave", "davepub"); // v3 (back)
  check("dave legacy key back at v3", daveLegacyV3 === 3, String(daveLegacyV3));
  const adopted = await usersStore.registerDeviceKey("user_dave", "dave-phone", "davepub");
  check("device adopts legacy key version", adopted === 3, String(adopted));

  // Re-save with the SAME pre-registry wrap → transition rule accepts it as
  // covering the adopted device.
  const migrated = await dictionaryStore.saveDictionary(chatD._id, "user_dave", {
    ciphertext: "mig2",
    iv: "iv1",
    authTag: "tag1",
    version: 2,
    wraps: [{ ...legacyWrap, deviceKeyVersion: 3 }],
  });
  check("legacy wrap covers adopted device on re-save", migrated.version === 2);

  // A different key does NOT adopt — fresh slots start at v1.
  const freshSlot = await usersStore.registerDeviceKey("user_dave", "dave-tab", "otherpub");
  check("different key starts fresh at v1", freshSlot === 1, String(freshSlot));

  console.log("Legacy key stability…");
  // Re-registering the IDENTICAL key must not bump the version — old-build
  // devices re-register on every load, and bumping would churn other
  // members' wraps into 422s.
  await usersStore.getOrCreateUserByClerkId("user_erin", { username: "erin" });
  const erinV1 = await usersStore.registerEncPublicKey("user_erin", "erinpubkey");
  check("erin legacy key at v1", erinV1 === 1, String(erinV1));
  const erinAgain = await usersStore.registerEncPublicKey("user_erin", "erinpubkey");
  check(
    "identical key re-registration keeps v1",
    erinAgain === 1,
    String(erinAgain),
  );
  const erinNew = await usersStore.registerEncPublicKey("user_erin", "erinpubkey2");
  check("a different key still bumps to v2", erinNew === 2, String(erinNew));

  console.log("DM without member docs…");
  // A DM whose chat doc exists but whose chat_members docs are missing —
  // loadParticipants must fall back to the chat-doc participant list.
  // Fresh users so neither has per-device slots (legacy "default" only).
  await usersStore.getOrCreateUserByClerkId("user_frank", { username: "frank" });
  await usersStore.getOrCreateUserByClerkId("user_grace", { username: "grace" });
  const dm = await chatsStore.getOrCreateDM("user_frank", "user_grace");
  const frankV = await usersStore.registerEncPublicKey("user_frank", "frankpubkey");
  const graceV = await usersStore.registerEncPublicKey("user_grace", "gracepubkey");
  check("dm users registered at v1", frankV === 1 && graceV === 1);
  const membersDb = couch().db.use("chat_members");
  for (const u of ["user_frank", "user_grace"]) {
    const doc = await membersDb.get(`${dm._id}:${u}`);
    await membersDb.destroy(doc._id, doc._rev);
  }
  const dmContext = await dictionaryStore.getDictionary(dm._id, "user_frank");
  check(
    "memberless DM falls back to chat-doc participants",
    dmContext.participants.length === 2,
    JSON.stringify(dmContext.participants.map((p) => p.userId)),
  );
  await dictionaryStore.saveDictionary(dm._id, "user_frank", {
    ciphertext: "dm",
    iv: "iv1",
    authTag: "tag1",
    version: 1,
    wraps: [
      { userId: "user_frank", deviceKeyVersion: frankV, encKey: "k", iv: "i", authTag: "t", wrapPub: "p" },
      { userId: "user_grace", deviceKeyVersion: graceV, encKey: "k", iv: "i", authTag: "t", wrapPub: "p" },
    ],
  });
  const dmAfter = await dictionaryStore.getDictionary(dm._id, "user_grace");
  check(
    "memberless DM round-trips",
    dmAfter.dictionary?.version === 1 && dmAfter.dictionary?.wraps.length === 2,
  );

  console.log("Passphrase-locked dictionaries (locked-v1)…");
  // A locked dictionary carries KDF metadata instead of wraps: access is
  // proven by possessing the passphrase, so no wrap coverage exists.
  await usersStore.getOrCreateUserByClerkId("user_hank", { username: "hank" });
  const chatL = await chatsStore.createGroupChat({
    creatorId: "user_alice",
    name: "Locked",
    memberIds: ["user_bob"],
    access: "protected",
  });
  const lockSaved = await dictionaryStore.saveDictionary(
    chatL._id,
    "user_alice",
    lockedPayload(1),
  );
  check("locked save ok without wraps", lockSaved.version === 1);
  const lockRead = await dictionaryStore.getDictionary(chatL._id, "user_bob");
  check(
    "locked format + kdf round-trip",
    lockRead.dictionary?.format === "locked-v1" &&
      lockRead.dictionary?.kdf?.alg === "pbkdf2-sha256" &&
      typeof lockRead.dictionary?.kdf?.salt === "string" &&
      lockRead.dictionary?.kdf.iterations === 600000,
    JSON.stringify(lockRead.dictionary),
  );
  check("locked dictionary reports no wraps", lockRead.dictionary?.wraps.length === 0);
  // Version rules are identical to legacy dictionaries.
  await expectErrorType(
    "locked same version rejected as conflict",
    "DictionaryVersionConflictError",
    () => dictionaryStore.saveDictionary(chatL._id, "user_alice", lockedPayload(1)),
  );
  const lockRekey = await dictionaryStore.saveDictionary(
    chatL._id,
    "user_bob",
    lockedPayload(2, "rekeyed"),
  );
  check("member can re-key a locked dictionary", lockRekey.version === 2);
  await expectErrorType(
    "invalid kdf alg rejected",
    "Error",
    () =>
      dictionaryStore.saveDictionary(chatL._id, "user_alice", {
        ...lockedPayload(3),
        kdf: { alg: "argon2", salt: "salt", iterations: 600000 },
      }),
  );
  await expectErrorType(
    "too-few kdf iterations rejected",
    "Error",
    () =>
      dictionaryStore.saveDictionary(chatL._id, "user_alice", {
        ...lockedPayload(3),
        kdf: { alg: "pbkdf2-sha256", salt: "salt", iterations: 100 },
      }),
  );
  await expectError("locked oversize blob rejected", () =>
    dictionaryStore.saveDictionary(chatL._id, "user_alice", {
      ...lockedPayload(3, "x".repeat(64 * 1024 + 1)),
    }),
  );
  // Legacy and locked dictionaries coexist across chats — the earlier
  // sections' chats stay readable after all of the above.
  const legacyStillOk = await dictionaryStore.getDictionary(chat._id, "user_alice");
  check(
    "legacy dictionary untouched alongside locked one",
    legacyStillOk.dictionary?.version === 5 &&
      legacyStillOk.dictionary?.wraps.length === 2,
    JSON.stringify(legacyStillOk.dictionary?.wraps),
  );

  console.log(failures === 0 ? "\nAll smoke checks passed ✓" : `\n${failures} check(s) failed ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
