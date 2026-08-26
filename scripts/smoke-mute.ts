#!/usr/bin/env tsx
import "dotenv/config";
import { chatsStore } from "../db/chats.store.js";
import { usersStore } from "../db/users.store.js";

const A = "smoke-mute-a-" + Date.now();
const B = "smoke-mute-b-" + Date.now();
const C = "smoke-mute-c-" + Date.now();
let chatId = "";

async function main() {
  await usersStore.getOrCreateUserByClerkId(A, { username: "AliceM", email: "a@smoke" });
  await usersStore.getOrCreateUserByClerkId(B, { username: "BobM", email: "b@smoke" });
  await usersStore.getOrCreateUserByClerkId(C, { username: "CarolM", email: "c@smoke" });

  const chat = await chatsStore.createGroupChat({ creatorId: A, name: "MuteTest", access: "private", memberIds: [B, C] });
  chatId = chat._id;
  console.log("created group", chatId);

  // ── Baseline: Bob can send ──
  const base = await chatsStore.sendMessageDeniedReasonLive(chatId, B);
  if (base) throw new Error("baseline denied: " + base);
  console.log("✓ baseline send allowed");

  // ── Mute Bob for 1 hour (future) ──
  await chatsStore.setMemberMuted(chatId, B, new Date(Date.now() + 3600e3).toISOString());
  const muted = await chatsStore.sendMessageDeniedReasonLive(chatId, B);
  if (!muted) throw new Error("muted should be denied");
  if (!muted.includes("muted")) throw new Error("reason missing muted keyword: " + muted);
  console.log("✓ muted → denied:", muted);

  // ── Expire mute (past date) ──
  await chatsStore.setMemberMuted(chatId, B, new Date(Date.now() - 1000).toISOString());
  const expired = await chatsStore.sendMessageDeniedReasonLive(chatId, B);
  if (expired) throw new Error("expired should be allowed, got: " + expired);
  console.log("✓ expired → allowed");

  // ── Forever mute ──
  const forever = new Date(Date.now() + 100 * 365 * 24 * 3600e3).toISOString();
  await chatsStore.setMemberMuted(chatId, B, forever);
  const foreverDenied = await chatsStore.sendMessageDeniedReasonLive(chatId, B);
  if (!foreverDenied) throw new Error("forever muted missing");
  console.log("✓ forever → denied:", foreverDenied);

  // ── Unmute ──
  await chatsStore.setMemberMuted(chatId, B, null);
  const unmuted = await chatsStore.sendMessageDeniedReasonLive(chatId, B);
  if (unmuted) throw new Error("unmuted should be allowed, got: " + unmuted);
  console.log("✓ unmuted → allowed");

  // ── Self-mute round-trip + ChatView data shape ──
  const future = new Date(Date.now() + 8 * 3600e3).toISOString();
  const smBefore = await chatsStore.setSelfMuted(chatId, B, future);
  if (smBefore !== future) throw new Error("setSelfMuted future failed");
  const viewMuted = await chatsStore.getChatById(chatId);
  const bParticipant = viewMuted?.participants.find((p) => p.user.userId === B);
  if (!bParticipant) throw new Error("B not found in participants");
  if (bParticipant.selfMutedUntil !== future) throw new Error("ChatView selfMutedUntil mismatch");
  if (bParticipant.mutedByUser !== true) throw new Error("ChatView computed mutedByUser should be true");
  console.log("✓ self-mute 8h → ChatView reflects mutedByUser=true, selfMutedUntil set");

  // ── Expired self-mute computes to false ──
  const past = new Date(Date.now() - 1000).toISOString();
  await chatsStore.setSelfMuted(chatId, B, past);
  const viewExpired = await chatsStore.getChatById(chatId);
  const bExpired = viewExpired?.participants.find((p) => p.user.userId === B);
  if (bExpired?.mutedByUser !== false) throw new Error("expired self-mute should compute mutedByUser=false");
  console.log("✓ expired self-mute → ChatView mutedByUser=false");

  const smAfter = await chatsStore.setSelfMuted(chatId, B, null);
  if (smAfter !== null) throw new Error("setSelfMuted null failed");
  const viewUnmuted = await chatsStore.getChatById(chatId);
  const bAfter = viewUnmuted?.participants.find((p) => p.user.userId === B);
  if (bAfter?.mutedByUser !== false) throw new Error("ChatView mutedByUser should be false");
  if (bAfter?.selfMutedUntil !== null) throw new Error("selfMutedUntil should be cleared");
  console.log("✓ self-unmute → mutedByUser=false, selfMutedUntil cleared");

  // ── Mute Carol then unmute ──
  await chatsStore.setMemberMuted(chatId, C, new Date(Date.now() + 8 * 3600e3).toISOString());
  const carolMuted = await chatsStore.sendMessageDeniedReasonLive(chatId, C);
  if (!carolMuted) throw new Error("Carol should be muted");
  console.log("✓ Carol muted:", carolMuted);

  await chatsStore.setMemberMuted(chatId, C, null);
  const carolUnmuted = await chatsStore.sendMessageDeniedReasonLive(chatId, C);
  if (carolUnmuted) throw new Error("Carol should be unmuted");
  console.log("✓ Carol unmuted");

  console.log("All 9 checks passed ✓");
}

main()
  .catch((err) => {
    console.error("FAIL", err);
    process.exit(1);
  })
  .finally(async () => {
    await chatsStore.deleteChat(chatId).catch(() => {});
  });
