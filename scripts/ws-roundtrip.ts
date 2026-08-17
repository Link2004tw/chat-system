// WS round-trip: connect to /ws/chat with a minted Clerk token, receive the
// history replay + Welcome marker, send a message, and verify the broadcast
// echo (with our pendingId) comes back.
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
  if (!SK || !ALICE_SESSION) {
    console.error("Missing CLERK_SECRET_KEY / E2E_ALICE_SESSION");
    process.exit(2);
  }

  const alice = await mintToken(ALICE_SESSION);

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
  const ws = new WebSocket(
    `${WS_BASE}/ws/chat?chatId=${chatId}&token=${alice}`,
  );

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
  check(
    "echo content matches sent message",
    echo?.content === "ws round-trip from alice",
    echo,
  );
  check("echo has author + createdAt", !!echo?.author?.userId && !!echo?.createdAt, echo);
  check("echo has a messageId", !!echo?.messageId, echo);

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error("WS round-trip crashed:", err);
  process.exit(1);
});
