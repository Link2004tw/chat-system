// Smoke test for the Firestore dictionary store + push-token / device-key
// storage (phase 6 of the Mongo → Firestore migration). Requires the
// Firestore emulator on localhost:8080:
//
//   npx firebase emulators:start --only firestore --project demo-chat
//   npx tsx scripts/smoke-dictionary.ts

process.env.FIRESTORE_EMULATOR_HOST ||= "localhost:8080";

import {
  getDictionary,
  saveDictionary,
  type DictionaryPayload,
} from "../db/dictionary.store.js";
import {
  getOrCreateUserByClerkId,
  getPushTokens,
  getUserByClerkId,
  getUsersByClerkIds,
  registerEncPublicKey,
  registerPushToken,
} from "../db/users.store.js";
import { createGroupChat } from "../db/chats.store.js";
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

async function expectError(label: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    check(label, false, "no error thrown");
  } catch {
    check(label, true);
  }
}

function payload(version: number, ciphertext = "abc"): DictionaryPayload {
  return {
    ciphertext,
    iv: "iv1",
    authTag: "tag1",
    version,
    wraps: [
      {
        userId: "user_bob",
        deviceKeyVersion: 1,
        encKey: "wrapkey",
        iv: "wiv",
        authTag: "wtag",
        wrapPub: "wpub",
      },
    ],
  };
}

async function wipe() {
  await firestore().recursiveDelete(firestore().collection("users"));
  await firestore().recursiveDelete(firestore().collection("usernames"));
  await firestore().recursiveDelete(firestore().collection("chats"));
}

async function main() {
  await wipe();

  await getOrCreateUserByClerkId("user_alice", { username: "alice" });
  await getOrCreateUserByClerkId("user_bob", { username: "bob" });
  await getOrCreateUserByClerkId("user_carol", { username: "carol" });
  const chat = await createGroupChat({
    creatorId: "user_alice",
    name: "Crypto",
    memberIds: ["user_bob"],
    access: "protected",
  });

  console.log("Device keys…");
  const v1 = await registerEncPublicKey("user_bob", "bobpubkey");
  check("public key version bumps to 1", v1 === 1, String(v1));
  const bob = await getUserByClerkId("user_bob");
  check("public key stored", bob?.encPublicKey === "bobpubkey");
  const v2 = await registerEncPublicKey("user_bob", "bobpubkey2");
  check("re-register bumps to 2", v2 === 2, String(v2));

  console.log("Push tokens…");
  await registerPushToken("user_alice", "tokA");
  await registerPushToken("user_bob", "tokB");
  await registerPushToken("user_carol", "tokC");
  const tokens = await getPushTokens(["user_alice", "user_bob", "user_carol", "user_nobody"]);
  check("push tokens resolved (unknown skipped)", tokens.length === 3 && tokens.includes("tokA") && tokens.includes("tokC"), tokens.join(","));
  await registerPushToken("user_alice", "tokA2");
  const tokens2 = await getPushTokens(["user_alice"]);
  check("token replaced", tokens2.length === 1 && tokens2[0] === "tokA2");
  const users = await getUsersByClerkIds(["user_alice", "user_carol"]);
  check("batch user lookup", users.length === 2 && users.some((u) => u.username === "carol"));

  console.log("Dictionary…");
  const none = await getDictionary(chat._id, "user_alice");
  check("no dictionary yet → null", none.dictionary === null);
  check("participants carry keys", none.participants.length === 2 && none.participants.find((p) => p.userId === "user_bob")?.encPublicKey === "bobpubkey2");

  const saved = await saveDictionary(chat._id, "user_alice", payload(1));
  check("save v1 ok", saved.version === 1);
  const after = await getDictionary(chat._id, "user_bob");
  check("dictionary round-trips", after.dictionary?.version === 1 && after.dictionary?.ciphertext === "abc" && after.dictionary?.wraps.length === 1);
  await expectError("same version rejected", () => saveDictionary(chat._id, "user_alice", payload(1)));
  await expectError("older version rejected", () => saveDictionary(chat._id, "user_alice", payload(0)));
  const saved2 = await saveDictionary(chat._id, "user_bob", payload(2, "newblob"));
  check("member can save newer version", saved2.version === 2);
  await expectError("non-member cannot save", () => saveDictionary(chat._id, "user_carol", payload(3)));
  await expectError("non-member cannot read", () => getDictionary(chat._id, "user_carol"));
  await expectError("oversize blob rejected", () =>
    saveDictionary(chat._id, "user_alice", payload(3, "x".repeat(64 * 1024 + 1))));

  console.log(failures === 0 ? "\nAll smoke checks passed ✓" : `\n${failures} check(s) failed ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
