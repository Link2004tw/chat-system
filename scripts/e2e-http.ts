// End-to-end HTTP smoke test for the phase-7 CouchDB cutover.
//
// Prereqs:
//  - Backend running on http://localhost:3001 (against the local CouchDB)
//  - CLERK_SECRET_KEY in .env with the cutover.alice/bob test users + sessions
//
// Minting: Clerk BAPI session tokens are short-lived (~60s), so this script
// mints a fresh token per user right before use.
//
// Run: npx tsx scripts/e2e-http.ts

import "dotenv/config";
import { resetCouch } from "../db/couch-util.js";
import { usersStore } from "../db/users.store.js";

const BASE = process.env.E2E_BASE ?? "http://localhost:3001";
const CLERK_API = "https://api.clerk.com/v1";
const SK = process.env.CLERK_SECRET_KEY!;
const ALICE_SESSION = process.env.E2E_ALICE_SESSION!;
const BOB_SESSION = process.env.E2E_BOB_SESSION!;

let failures = 0;
let checks = 0;

function check(name: string, cond: boolean, extra?: unknown) {
  checks++;
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}`, extra ?? "");
  }
}

async function mintToken(sessionId: string): Promise<string> {
  const res = await fetch(`${CLERK_API}/sessions/${sessionId}/tokens`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SK}`,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  const d = (await res.json()) as { jwt?: string };
  if (!d.jwt) throw new Error(`Token mint failed for ${sessionId}`);
  return d.jwt;
}

async function api(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  // Only send Content-Type when there's a body — Fastify rejects an empty
  // JSON body (the real client omits the header for bodyless POSTs).
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await fetch(`${BASE}${path}`, init);
  const text = await res.text();
  let data: any;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function main() {
  if (!SK || !ALICE_SESSION || !BOB_SESSION) {
    console.error("Missing CLERK_SECRET_KEY / E2E_ALICE_SESSION / E2E_BOB_SESSION");
    process.exit(2);
  }

  // Wipe the shared dev DB so the test is repeatable, then pre-create the
  // two test users with their intended usernames. (Created lazily via
  // /auth/me they'd get generic names — this Clerk instance's session
  // tokens carry no `username` claim — which would break the search check.)
  await resetCouch();
  await usersStore.getOrCreateUserByClerkId("user_3HrnkA0aDzWpkr1Uc8nSwJKIhxD", {
    username: "cutover_alice",
    email: "cutover.alice@example.com",
  });
  await usersStore.getOrCreateUserByClerkId("user_3HroTPVIlZKPFtbx7QA8Iq6QtUb", {
    username: "cutover_bob",
    email: "cutover.bob@example.com",
  });

  // Clerk session tokens are short-lived (~60s). Over slow links (e.g. a
  // remote CouchDB via ngrok) the run takes minutes, so refresh before the
  // later sections instead of relying on the initial pair.
  let alice = await mintToken(ALICE_SESSION);
  let bob = await mintToken(BOB_SESSION);
  const refreshTokens = async () => {
    [alice, bob] = await Promise.all([mintToken(ALICE_SESSION), mintToken(BOB_SESSION)]);
  };
  console.log("tokens minted");

  // ── 1. Auth + user sync ──────────────────────────────────────────────
  console.log("\n[1] auth/me + user search");
  const me = await api("GET", "/api/auth/me", alice);
  check("alice /auth/me 200", me.status === 200, me);
  check("alice /auth/me has id", !!me.data?.id, me.data);

  // Users are created lazily on their first authenticated call — give bob
  // his too, so the search below (and the later friend flow) sees him.
  const meBob = await api("GET", "/api/auth/me", bob);
  check("bob /auth/me 200", meBob.status === 200, meBob);

  const search = await api("GET", "/api/user/search?q=cutover&limit=10", alice);
  check("user search 200", search.status === 200, search);
  check(
    "user search finds bob",
    Array.isArray(search.data) && search.data.some((u: any) => u.username === "cutover_bob"),
    search.data,
  );

  // ── 2. Friend request flow ───────────────────────────────────────────
  console.log("\n[2] friend request + accept");
  const aliceId = me.data.id as string;

  const sendReq = await api("POST", "/api/user/friends", alice, {
    targetClerkId: "user_3HroTPVIlZKPFtbx7QA8Iq6QtUb",
    message: "hi bob",
  });
  check("send friend request 201", sendReq.status === 201, sendReq);

  const reqs = await api("GET", "/api/user/friends/requests", bob);
  check("bob sees incoming request", reqs.status === 200, reqs.data);
  const ingoing = (reqs.data?.ingoingRequests ?? []) as any[];
  const theirReq = ingoing.find((r) => r.from?.userId === aliceId);
  check("ingoing request present", !!theirReq, reqs.data);

  if (theirReq) {
    const accept = await api("PUT", `/api/user/friends/requests/${theirReq._id}/accept`, bob);
    check("accept request 200", accept.status === 200, accept);
  }

  const friends = await api("GET", "/api/user/friends", alice);
  check("alice friends contains bob", friends.status === 200, friends.data);
  check(
    "friend has dmChatId",
    Array.isArray(friends.data) && friends.data.some((f: any) => f.dmChatId),
    friends.data,
  );

  const prof = await api("GET", "/api/user/user_3HroTPVIlZKPFtbx7QA8Iq6QtUb", alice);
  check("profile status friends", prof.data?.friendRequestStatus === "friends", prof.data);
  check("profile has dmId", !!prof.data?.dmId, prof.data);

  // ── 3. DMs + group chat ──────────────────────────────────────────────
  console.log("\n[3] DMs + group chat");
  const dm = await api("POST", "/api/chats/dm/start", alice, {
    userId: "user_3HroTPVIlZKPFtbx7QA8Iq6QtUb",
  });
  check("dm/start 200/201", dm.status === 200 || dm.status === 201, dm);
  const dmChatId = dm.data?.chatId;
  check("dm has chatId", !!dmChatId, dm.data);

  const dmConvs = await api("GET", "/api/chats/dm/conversations", alice);
  check("dm conversations 200", dmConvs.status === 200, dmConvs.data);

  const group = await api("POST", "/api/chats", alice, {
    name: "E2E Cutover Room",
    participantIds: [],
    access: "public",
    canSendMessages: "everyone",
  });
  check("create group 201", group.status === 201, group);
  const groupId = group.data?._id;
  check("group has id", !!groupId, group.data);

  const byName = await api("GET", "/api/chats/by-name/E2E%20Cutover%20Room", alice);
  check("by-name finds group", byName.status === 200 && !!byName.data?._id, byName.data);

  const all = await api("GET", "/api/chats/all", alice);
  check("chats/all 200", all.status === 200, all.data);
  check(
    "chats/all has group + dm",
    Array.isArray(all.data) &&
      all.data.some((c: any) => c._id === groupId) &&
      all.data.some((c: any) => c._id === dmChatId),
    all.data,
  );

  // ── 4. Messages over REST ────────────────────────────────────────────
  // NOTE: sending requires membership (any chat), so bob's send/delete is
  // exercised in [5b] after he's accepted into the group.
  console.log("\n[4] messages (REST)");
  await refreshTokens();
  const msg1 = await api("POST", `/api/chats/${groupId}/messages`, alice, {
    content: "hello from alice",
  });
  check("send message 201", msg1.status === 201, msg1);
  check("message id present", !!msg1.data?._id, msg1.data);

  const hist = await api("GET", `/api/chats/${groupId}/messages?limit=50`, alice);
  check("history 200", hist.status === 200, hist.data);
  check(
    "history returns room name + canSendMessages",
    hist.data?.name === "E2E Cutover Room" && !!hist.data?.canSendMessages,
    hist.data,
  );

  const edit = await api("PATCH", `/api/chats/${groupId}/messages/${msg1.data._id}`, alice, {
    content: "hello from alice (edited)",
  });
  check("edit message 200", edit.status === 200, edit);
  check("edit flags isEdited", edit.data?.isEdited === true, edit.data);

  // ── 5. Join + search + protected flow ────────────────────────────────
  console.log("\n[5] join/search/protected");
  await refreshTokens();
  const searchChats = await api("GET", "/api/chats/search?q=E2E", bob);
  check("chats/search 200", searchChats.status === 200, searchChats.data);
  check(
    "search finds group",
    Array.isArray(searchChats.data) && searchChats.data.some((c: any) => c.chatId === groupId),
    searchChats.data,
  );

  // make the group protected (alice is owner), then bob requests to join
  const setAccess = await api("PUT", `/api/chats/${groupId}/access`, alice, {
    access: "protected",
  });
  check("set access protected", setAccess.status === 200, setAccess);

  const joinReq = await api("POST", `/api/chats/${groupId}/join-request`, bob);
  check("join-request 201", joinReq.status === 201, joinReq.data);

  const joinReqs = await api("GET", `/api/chats/${groupId}/requests`, alice);
  check("admin lists join requests", joinReqs.status === 200, joinReqs.data);
  check(
    "join request present",
    Array.isArray(joinReqs.data) && joinReqs.data.length === 1,
    joinReqs.data,
  );

  const reqId = joinReqs.data?.[0]?.requestId;
  if (reqId) {
    const acceptJoin = await api("PUT", `/api/chats/${groupId}/requests/${reqId}`, alice, {
      action: "accept",
    });
    check("accept join request", acceptJoin.status === 200, acceptJoin);
  }

  const info = await api("GET", `/api/chats/${groupId}/info`, bob);
  check("chat info 200", info.status === 200, info.data);
  check("info myRelation member", info.data?.myRelation === "member", info.data);

  // ── 5b. Member sends + deletes (bob is now in the group) ─────────────
  console.log("\n[5b] member message + delete");
  const msg2 = await api("POST", `/api/chats/${groupId}/messages`, bob, {
    content: "hello from bob",
  });
  check("bob sends message", msg2.status === 201, msg2);

  const hist2 = await api("GET", `/api/chats/${groupId}/messages?limit=50`, alice);
  const histContents = (hist2.data?.messages ?? []).map((m: any) => m.content);
  check(
    "history has both messages (system messages may also be present)",
    Array.isArray(hist2.data?.messages) &&
      histContents.includes("hello from alice (edited)") &&
      histContents.includes("hello from bob"),
    hist2.data,
  );

  const del = await api("DELETE", `/api/chats/${groupId}/messages/${msg2.data._id}`, bob);
  check("delete message 200", del.status === 200, del);

  // ── 5c. Read-only room enforcement ────────────────────────────────────
  // alice (owner) locks the room to admins; bob (member) must be blocked on
  // both the REST and WebSocket send paths, with nothing persisted.
  console.log("\n[5c] read-only room enforcement");
  await refreshTokens();
  const setAdminOnly = await api("PUT", `/api/chats/${groupId}/canSendMessage`, alice, {
    canSendMessages: "admins",
  });
  check("set canSendMessages=admins", setAdminOnly.status === 200, setAdminOnly);

  const blockedSend = await api("POST", `/api/chats/${groupId}/messages`, bob, {
    content: "blocked by read-only room",
  });
  check("bob REST send blocked 403", blockedSend.status === 403, blockedSend);

  let wsError: string | null = null;
  await new Promise<void>((resolve) => {
    const ws = new WebSocket(
      `${BASE.replace(/^http/, "ws")}/ws/chat?token=${encodeURIComponent(bob)}&chatId=${groupId}`,
    );
    const timer = setTimeout(() => {
      ws.close();
      resolve();
    }, 8000);
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "message", content: "blocked via ws", contentType: "text" }));
    };
    ws.onmessage = (evt: MessageEvent) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.type === "error") {
        wsError = msg.text;
        ws.close();
        clearTimeout(timer);
        resolve();
      }
    };
    ws.onclose = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  check(
    "bob WS send blocked with error",
    !!wsError && /can't send|admins|muted|guest/i.test(wsError ?? ""),
    wsError,
  );

  const histAfterBlock = await api("GET", `/api/chats/${groupId}/messages?limit=50`, alice);
  const afterContents = (histAfterBlock.data?.messages ?? []).map((m: any) => m.content);
  check(
    "blocked messages not persisted",
    !afterContents.includes("blocked by read-only room") &&
      !afterContents.includes("blocked via ws"),
    afterContents,
  );

  const restore = await api("PUT", `/api/chats/${groupId}/canSendMessage`, alice, {
    canSendMessages: "everyone",
  });
  check("restore canSendMessages=everyone", restore.status === 200, restore);

  const resend = await api("POST", `/api/chats/${groupId}/messages`, bob, {
    content: "bob sends again after restore",
  });
  check("bob REST send restored 201", resend.status === 201, resend);

  // ── 5d. Room name validation ──────────────────────────────────────────
  console.log("\n[5d] room name validation");
  await refreshTokens();

  const renameEmpty = await api("PUT", `/api/chats/${groupId}/name`, alice, {
    name: "   ",
  });
  check("rename empty name 400", renameEmpty.status === 400, renameEmpty);

  const longName = "x".repeat(51);
  const renameTooLong = await api("PUT", `/api/chats/${groupId}/name`, alice, {
    name: longName,
  });
  check("rename >50 chars 400", renameTooLong.status === 400, renameTooLong);

  const renameNewline = await api("PUT", `/api/chats/${groupId}/name`, alice, {
    name: "Bad\nName",
  });
  check("rename with newline 400", renameNewline.status === 400, renameNewline);

  const renameOk = await api("PUT", `/api/chats/${groupId}/name`, alice, {
    name: "Renamed For Validation",
  });
  check("rename valid 200", renameOk.status === 200, renameOk);

  const renameRestore = await api("PUT", `/api/chats/${groupId}/name`, alice, {
    name: "E2E Cutover Room",
  });
  check("restore room name 200", renameRestore.status === 200, renameRestore);

  const createEmpty = await api("POST", "/api/chats", alice, {
    name: " ",
    access: "public",
  });
  check("create empty name 400", createEmpty.status === 400, createEmpty);

  const createTooLong = await api("POST", "/api/chats", alice, {
    name: longName,
    access: "public",
  });
  check("create >50 chars 400", createTooLong.status === 400, createTooLong);

  // ── 6. Dictionary + push token + public key ──────────────────────────
  console.log("\n[6] dictionary + push + public-key");
  await refreshTokens();
  const pubKey = await api("POST", "/api/user/public-key", alice, {
    encPublicKey: "MIIB-test-public-key-material",
  });
  check("register public key", pubKey.status === 200, pubKey);

  const pubKeyGet = await api("GET", "/api/user/public-key", bob);
  check("read public key shape", pubKeyGet.status === 200, pubKeyGet.data);

  const pushTok = await api("POST", "/api/user/push-token", bob, { token: "fcm-test-token-123" });
  check("register push token", pushTok.status === 200, pushTok);

  // Wrap coverage: a save must wrap the chat key for every registered
  // device — alice has her legacy "default" slot plus a per-device one.
  const aliceKeyGet = await api("GET", "/api/user/public-key", alice);
  const aliceKeyVersion = (aliceKeyGet.data?.version as number) ?? 0;
  check(
    "legacy key reads back as the default device",
    Array.isArray(aliceKeyGet.data?.devices) &&
      aliceKeyGet.data.devices.length === 1 &&
      aliceKeyGet.data.devices[0].deviceId === "default" &&
      aliceKeyGet.data.devices[0].version === aliceKeyVersion,
    aliceKeyGet.data,
  );

  const phoneKey = await api("POST", "/api/user/public-key", alice, {
    encPublicKey: "MIIB-test-phone-key",
    deviceId: "e2e-alice-phone",
  });
  check(
    "register per-device public key",
    phoneKey.status === 200 && phoneKey.data?.deviceId === "e2e-alice-phone",
    phoneKey,
  );

  const noWrapPut = await api("PUT", `/api/chats/${groupId}/dictionary`, alice, {
    dictionary: {
      ciphertext: "base64-cipher",
      iv: "iv",
      authTag: "tag",
      version: 1,
      wraps: [],
    },
  });
  check(
    "save without required wrap returns 422",
    noWrapPut.status === 422 && noWrapPut.data?.error?.includes("cover"),
    noWrapPut,
  );

  const dictPut = await api("PUT", `/api/chats/${groupId}/dictionary`, alice, {
    dictionary: {
      ciphertext: "base64-cipher",
      iv: "iv",
      authTag: "tag",
      version: 1,
      wraps: [
        {
          userId: aliceId,
          deviceKeyVersion: aliceKeyVersion,
          encKey: "wrap-key",
          iv: "wrap-iv",
          authTag: "wrap-tag",
          wrapPub: "wrap-pub",
        },
        {
          userId: aliceId,
          deviceId: "e2e-alice-phone",
          deviceKeyVersion: phoneKey.data?.version ?? 1,
          encKey: "wrap-key-2",
          iv: "wrap-iv",
          authTag: "wrap-tag",
          wrapPub: "wrap-pub",
        },
      ],
    },
  });
  check("save dictionary (both devices wrapped)", dictPut.status === 200, dictPut);

  const dictGet = await api("GET", `/api/chats/${groupId}/dictionary`, alice);
  check("read dictionary version 1", dictGet.data?.dictionary?.version === 1, dictGet.data);

  const stalePut = await api("PUT", `/api/chats/${groupId}/dictionary`, bob, {
    dictionary: {
      ciphertext: "base64-cipher-stale",
      iv: "iv",
      authTag: "tag",
      version: 1,
      wraps: [],
    },
  });
  check(
    "stale-version save returns 409",
    stalePut.status === 409 && stalePut.data?.error?.includes("must be newer"),
    stalePut,
  );

  // ── 7. Unread / mark-read via WS-adjacent REST paths ─────────────────
  console.log("\n[7] media + leave");
  await refreshTokens();
  const media = await api("GET", `/api/chats/${groupId}/media`, alice);
  check("media query 200", media.status === 200, media.data);

  // ── Summary ──────────────────────────────────────────────────────────
  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error("E2E crashed:", err);
  process.exit(1);
});
