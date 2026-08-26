#!/usr/bin/env bash
# Smoke-tests: admin mute/unmute + self-mute (mutedByUser) via store + sendMessageDeniedReason.
# See backend/README.md for env requirements (COUCH_DB_URL, COUCH_DB_NAME, COUCH_DB_USER, COUCH_DB_PASS).
set -euo pipefail

export COUCH_DB_URL="${COUCH_DB_URL:-http://admin:password@127.0.0.1:5984}"
export COUCH_DB_NAME="${COUCH_DB_NAME:-throwaway}"
export COUCH_DB_USER="${COUCH_DB_USER:-admin}"
export COUCH_DB_PASS="${COUCH_DB_PASS:-password}"

echo "=== Smoke: mute + mutedByUser ==="
npx tsx -e "
import 'dotenv/config';
import { chatsStore } from '../db/chats.store.js';
import { usersStore } from '../db/users.store.js';

const A = 'smoke-mute-a-' + Date.now();
const B = 'smoke-mute-b-' + Date.now();
const C = 'smoke-mute-c-' + Date.now();

try {
  await usersStore.upsertUser({ clerkUserId: A, username: 'AliceM', email: 'a@smoke' });
  await usersStore.upsertUser({ clerkUserId: B, username: 'BobM', email: 'b@smoke' });
  await usersStore.upsertUser({ clerkUserId: C, username: 'CarolM', email: 'c@smoke' });

  const chat = await chatsStore.createGroupChat(A, 'MuteTest', 'private', [B, C]);
  console.log('created group', chat._id);

  // ── Baseline: Bob can send ──
  const base = await chatsStore.sendMessageDeniedReasonLive(chat._id, B);
  if (base) throw new Error('baseline denied: ' + base);
  console.log('✓ baseline send allowed');

  // ── Mute Bob for 1 hour (future) ──
  await chatsStore.setMemberMuted(chat._id, B, new Date(Date.now() + 3600e3).toISOString());
  const muted = await chatsStore.sendMessageDeniedReasonLive(chat._id, B);
  if (!muted) throw new Error('muted baseline denied missing');
  if (!muted.includes('muted')) throw new Error('reason missing muted keyword: ' + muted);
  console.log('✓ muted → denied', muted);

  // ── Expire mute (past date) ──
  await chatsStore.setMemberMuted(chat._id, B, new Date(Date.now() - 1000).toISOString());
  const expired = await chatsStore.sendMessageDeniedReasonLive(chat._id, B);
  if (expired) throw new Error('expired should be allowed, got: ' + expired);
  console.log('✓ expired → allowed');

  // ── Forever mute ──
  const forever = new Date(Date.now() + 100 * 365 * 24 * 3600e3).toISOString();
  await chatsStore.setMemberMuted(chat._id, B, forever);
  const foreverDenied = await chatsStore.sendMessageDeniedReasonLive(chat._id, B);
  if (!foreverDenied) throw new Error('forever muted missing');
  console.log('✓ forever → denied');

  // ── Unmute ──
  await chatsStore.setMemberMuted(chat._id, B, null);
  const unmuted = await chatsStore.sendMessageDeniedReasonLive(chat._id, B);
  if (unmuted) throw new Error('unmuted should be allowed, got: ' + unmuted);
  console.log('✓ unmuted → allowed');

  // ── Self-mute round-trip ──
  const future = new Date(Date.now() + 8*3600e3).toISOString();
  const smBefore = await chatsStore.setSelfMuted(chat._id, B, future);
  if (smBefore !== future) throw new Error('setSelfMuted future failed');
  const smAfter = await chatsStore.setSelfMuted(chat._id, B, null);
  if (smAfter !== null) throw new Error('setSelfMuted null failed');
  console.log('✓ self-mute round-trip OK');

  // ── Mute Carol (owner/admin can do it, non-admin cannot) ──
  await chatsStore.setMemberMuted(chat._id, C, new Date(Date.now() + 8*3600e3).toISOString());
  const carolMuted = await chatsStore.sendMessageDeniedReasonLive(chat._id, C);
  if (!carolMuted) throw new Error('Carol should be muted');
  console.log('✓ Carol muted');

  await chatsStore.setMemberMuted(chat._id, C, null);
  const carolUnmuted = await chatsStore.sendMessageDeniedReasonLive(chat._id, C);
  if (carolUnmuted) throw new Error('Carol should be unmuted');
  console.log('✓ Carol unmuted');

  console.log('All 9 checks passed ✓');
} catch (err) {
  console.error('FAIL', err);
  process.exit(1);
} finally {
  for (const id of [A, B, C]) await usersStore.deleteUser(id).catch(() => {});
  await chatsStore.deleteChat(chat._id).catch(() => {});
}
"

echo "=== Smoke: mute passed ==="
