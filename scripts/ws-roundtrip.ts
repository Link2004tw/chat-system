// WS round-trip: connect to /ws/chat with a minted Clerk token, receive the
// history replay + Welcome marker, send a message, and verify the broadcast
// echo (with our pendingId) comes back. The token travels in the
// `Sec-WebSocket-Protocol` header (`chat, <jwt>`), never in the URL.
//
// Prereqs: backend running on localhost:3001 against CouchDB, E2E group
// "E2E Cutover Room" exists (created by e2e-http.ts).
//
// Run: npx tsx scripts/ws-roundtrip.ts

import "dotenv/config";

const BASE = "http://localhost:3001";
const WS_BASE = "ws://localhost:3001";
const CLERK_API = "https://api.clerk.com/v1";
const SK = process.env.CLERK_SECRET_KEY!;
const ALICE_SESSION = process.env.E2E_ALICE_SESSION!;
const BOB_SESSION = process.env.E2E_BOB_SESSION!;

let failures = 0;
let checks = 0;
function check(name: string, cond: boolean, extra?: unknown) {
  checks++;
  if (cond) console.log(`  ✓ ${name}`);
  else {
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

async function main() {
  if (!SK || !ALICE_SESSION || !BOB_SESSION) {
    console.error("Missing CLERK_SECRET_KEY / E2E_ALICE_SESSION / E2E_BOB_SESSION");
    process.exit(2);
  }

  const alice = await mintToken(ALICE_SESSION);
  const bob = await mintToken(BOB_SESSION);

  // Find the E2E group created by e2e-http.ts.
  const byName = await fetch(
    `${BASE}/api/chats/by-name/${encodeURIComponent("E2E Cutover Room")}`,
    { headers: { Authorization: `Bearer ${alice}` } },
  );
  const chat = (await byName.json()) as { _id?: string; name?: string };
  check("by-name finds E2E group", byName.status === 200 && !!chat._id, chat);
  if (!chat._id) {
    console.error("Run e2e-http.ts first to create the E2E Cutover Room.");
    process.exit(1);
  }
  const chatId = chat._id;

  console.log(`\nconnecting ws to chat ${chatId}…`);
  const ws = new WebSocket(`${WS_BASE}/ws/chat?chatId=${chatId}`, ["chat", alice]);

  const history: string[] = [];
  let gotWelcome = false;
  let echo: any = null;

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WS round-trip timed out")), 30000);

    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data as string);
      if (msg.type === "system" && msg.text === "Welcome!") {
        gotWelcome = true;
        return;
      }
      if (msg.type === "message") {
        if (msg.pendingId === "ws-roundtrip-1") {
          echo = msg;
          clearTimeout(timer);
          ws.close();
          resolve();
        } else {
          history.push(msg.content);
        }
      }
    };
    ws.onerror = (err) => reject(new Error(`WS error: ${err}`));
    ws.onclose = () => {};

    // Wait for the history replay + Welcome marker before sending.
    const sendTimer = setInterval(() => {
      if (gotWelcome) {
        clearInterval(sendTimer);
        ws.send(
          JSON.stringify({
            type: "message",
            content: "ws round-trip from alice",
            contentType: "text",
            pendingId: "ws-roundtrip-1",
          }),
        );
      }
    }, 250);
  });

  check("received Welcome marker", gotWelcome);
  check("history replay delivered messages", history.length >= 1, history);
  check("echo came back with our pendingId", !!echo && echo.pendingId === "ws-roundtrip-1", echo);
  check("echo content matches sent message", echo?.content === "ws round-trip from alice", echo);
  check("echo has author + createdAt", !!echo?.author?.userId && !!echo?.createdAt, echo);
  check("echo has a messageId", !!echo?.messageId, echo);

  // Phase 2: edit the sent message (positive round-trip).
  console.log("\nphase 2: edit round-trip…");
  const ws2 = await openRoomSocket(chatId, alice);
  ws2.send(
    JSON.stringify({
      type: "edit",
      messageId: echo.messageId,
      newContent: "edited via ws-roundtrip",
    }),
  );
  const edit = await waitForEvent(ws2, (m) => m.type === "edit" && m.messageId === echo.messageId);
  check("edit broadcast came back", !!edit && edit.isEdited === true, edit);
  check("edit content matches", edit?.content === "edited via ws-roundtrip", edit);

  // Phase 3: delete the sent message (positive round-trip).
  console.log("\nphase 3: delete round-trip…");
  ws2.send(JSON.stringify({ type: "delete", messageId: echo.messageId }));
  const del = await waitForEvent(ws2, (m) => m.type === "delete" && m.messageId === echo.messageId);
  check("delete broadcast came back", !!del, del);
  ws2.close();

  // Phase 4: the deleted message is excluded from history (REST).
  console.log("\nphase 4: history excludes the deleted message…");
  const histRes = await fetch(`${BASE}/api/chats/${chatId}/messages?limit=100`, {
    headers: authHeader(alice),
  });
  const hist = (await histRes.json()) as { messages: { _id: string }[] };
  check(
    "deleted message excluded from history",
    !hist.messages.some((m) => m._id === echo.messageId),
    hist.messages.map((m) => m._id),
  );

  // Phase 5: cross-room edit/delete must be rejected (room-ownership check).
  console.log("\nphase 5: cross-room edit/delete rejected…");
  const createRes = await fetch(`${BASE}/api/chats`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeader(alice) },
    body: JSON.stringify({ name: `WS RTT temp ${Date.now()}`, access: "public" }),
  });
  const chatB = (await createRes.json()) as { _id?: string };
  check("created temp chat B", [200, 201].includes(createRes.status) && !!chatB._id, chatB);

  const bMsgRes = await fetch(`${BASE}/api/chats/${chatB._id}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeader(alice) },
    body: JSON.stringify({ content: "cross-room delete target" }),
  });
  const bMsg = (await bMsgRes.json()) as { _id?: string; messageId?: string };
  const bMsgId = bMsg._id ?? bMsg.messageId!;
  check("posted message to chat B", !!bMsgId, bMsg);

  const ws3 = await openRoomSocket(chatId, alice);
  ws3.send(JSON.stringify({ type: "delete", messageId: bMsgId }));
  ws3.send(JSON.stringify({ type: "edit", messageId: bMsgId, newContent: "hax" }));

  let leaked = false;
  ws3.onmessage = (ev) => {
    const m = JSON.parse(ev.data as string) as {
      type?: string;
      messageId?: string;
    };
    if ((m.type === "delete" || m.type === "edit") && m.messageId === bMsgId) {
      leaked = true;
    }
  };
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 2500);
    ws3.onclose = () => {
      clearTimeout(t);
      resolve(null);
    };
  });
  check("no cross-room delete/edit broadcast leaked to chat A", !leaked);
  ws3.close();

  const bHistRes = await fetch(`${BASE}/api/chats/${chatB._id}/messages?limit=20`, {
    headers: authHeader(alice),
  });
  const bHist = (await bHistRes.json()) as { messages: Record<string, unknown>[] };
  const bDoc = bHist.messages.find((m) => m._id === bMsgId);
  check("cross-room delete rejected (message still in chat B)", !!bDoc, bHist.messages);
  check(
    "cross-room edit rejected (content unchanged)",
    bDoc?.content === "cross-room delete target",
    bDoc,
  );

  // Phase 6: mid-session permission changes must bind open sockets
  // (stale-snapshot regression — the "ex-friend keeps sending" bug).
  console.log("\nphase 6: unfriend mid-session → open socket denied…");
  // Alice + bob are friends (e2e-http.ts section [2]) sharing the DM.
  const dmStart = await fetch(`${BASE}/api/chats/dm/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeader(alice) },
    body: JSON.stringify({ userId: "user_3HroTPVIlZKPFtbx7QA8Iq6QtUb" }),
  });
  const dmData = (await dmStart.json()) as { chatId?: string };
  check("dm/start resolves", [200, 201].includes(dmStart.status) && !!dmData.chatId, dmData);
  const dmChatId = dmData.chatId!;

  // Bob opens a socket to the DM and waits for Welcome.
  const wsDm = await openRoomSocket(dmChatId, bob);

  // While bob is connected, alice removes him as a friend (locks the DM).
  const unfriend = await fetch(`${BASE}/api/user/friends/user_3HroTPVIlZKPFtbx7QA8Iq6QtUb`, {
    method: "DELETE",
    headers: authHeader(alice),
  });
  check("alice unfriended bob", unfriend.status === 200, unfriend.status);

  // Bob sends over the STILL-OPEN socket — must be rejected now.
  let denial: any = null;
  const staleEcho: any[] = [];
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 3000);
    wsDm.onmessage = (ev) => {
      const m = JSON.parse(ev.data as string);
      // The unfriend lock denies via the admins-only policy; the live
      // friendship check is the second line of defense.
      if (
        m.type === "error" &&
        (/(friend|admin)/i.test(m.text ?? "") || /not a member/i.test(m.text ?? ""))
      ) {
        denial = m;
        clearTimeout(timer);
        resolve();
      } else if (m.type === "message") {
        staleEcho.push(m);
      }
    };
    wsDm.send(
      JSON.stringify({
        type: "message",
        content: "should be denied post-unfriend",
        contentType: "text",
        pendingId: "ws-roundtrip-6",
      }),
    );
  });
  check("post-unfriend send denied on open socket", !!denial, denial);
  check("no message was persisted via stale state", staleEcho.length === 0, staleEcho);
  wsDm.close();

  // Restore friendship so repeat runs work.
  await fetch(`${BASE}/api/user/friends`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeader(alice) },
    body: JSON.stringify({ targetClerkId: "user_3HroTPVIlZKPFtbx7QA8Iq6QtUb" }),
  }).catch(() => {});
  await fetch(`${BASE}/api/user/friends/requests`).catch(() => {});

  // Cleanup the temp chat.
  await fetch(`${BASE}/api/chats/${chatB._id}`, {
    method: "DELETE",
    headers: authHeader(alice),
  }).catch(() => {});

  console.log(`\n${checks - failures}/${checks} checks passed`);
  process.exit(failures > 0 ? 1 : 0);
}

function authHeader(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

/** Opens a /ws/chat socket and resolves once the server has sent Welcome. */
function openRoomSocket(chatId: string, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/ws/chat?chatId=${chatId}`, ["chat", token]);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("timed out waiting for Welcome"));
    }, 20000);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data as string);
      if (msg.type === "system" && msg.text === "Welcome!") {
        clearTimeout(timer);
        resolve(ws);
      }
    };
    ws.onerror = (err) => reject(new Error(`WS connect error: ${err}`));
  });
}

/** Resolves with the first inbound frame matching [predicate]. */
function waitForEvent(
  ws: WebSocket,
  predicate: (msg: any) => boolean,
  timeoutMs = 15000,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("timed out waiting for event"));
    }, timeoutMs);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data as string);
      if (predicate(msg)) {
        clearTimeout(timer);
        resolve(msg);
      }
    };
    ws.onerror = (err) => reject(new Error(`WS error: ${err}`));
  });
}

main().catch((err) => {
  console.error("WS round-trip crashed:", err);
  process.exit(1);
});
