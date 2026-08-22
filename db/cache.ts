// Optional Redis cache layer (backend/tasks.md Phase 11). A thin read-through
// cache over CouchDB: user public profiles, chat views, and unread counts.
//
// Graceful by design — Redis is optional. `init()` connects + pings once at
// boot; on any failure every cache op becomes a guarded no-op and the app
// behaves exactly as it does today (like the client-side Hive lock fallback).
// Command errors are caught and logged per-op; they never fail a request.
//
// Key namespaces (`chat:v1:` prefix):
//   user:<clerkId>            public profile { userId, username, profileImageUrl } — TTL 5m
//   chat:<chatId>             ChatView (dictionary/dictionaryWraps excluded) — TTL 2m
//   unread:<chatId>:<clerkId> unread message count — TTL 30s

import { createClient } from "redis";

/** The subset of the redis client API the cache uses (the full v6 generic
 * types are too noisy to thread through here). */
interface RedisLike {
  connect(): Promise<void>;
  ping(): Promise<unknown>;
  quit(): Promise<unknown>;
  get(key: string): Promise<string | null>;
  mGet(keys: string[]): Promise<(string | null)[]>;
  set(key: string, value: string, opts: { PX: number }): Promise<unknown>;
  // redis v6 DEL takes a single RedisVariadicArgument (one array or one key) —
  // extra positional args are silently dropped, so always pass an array.
  del(keys: string[]): Promise<unknown>;
  incr(key: string): Promise<number>;
  pExpire(key: string, ms: number): Promise<unknown>;
  pTtl(key: string): Promise<number>;
  sAdd(key: string, member: string): Promise<unknown>;
  sRem(key: string, member: string): Promise<unknown>;
  sMembers(key: string): Promise<string[]>;
  scanIterator(opts: { MATCH: string; COUNT: number }): AsyncIterable<string>;
}

const TTL_USER_MS = 5 * 60 * 1000; // 5 minutes
const TTL_CHAT_MS = 2 * 60 * 1000; // 2 minutes
const TTL_UNREAD_MS = 30 * 1000; // 30 seconds

const userKey = (clerkId: string) => `chat:v1:user:${clerkId}`;
const chatKey = (chatId: string) => `chat:v1:chat:${chatId}`;
const unreadKey = (chatId: string, clerkId: string) => `chat:v1:unread:${chatId}:${clerkId}`;
// Membership set of unread keys for a chat — lets invalidateUnread find all
// of a chat's unread keys without a (rehash-flaky) SCAN.
const unreadSetKey = (chatId: string) => `chat:v1:unreadset:${chatId}`;

let _client: RedisLike | null = null;
let _healthy = false;

export function isCacheHealthy(): boolean {
  return _healthy;
}

/**
 * Connects to Redis (reads `REDIS_URL`) and pings. Non-fatal: on any failure
 * (unset URL, unreachable server, auth error) the cache stays disabled and
 * boot continues. Idempotent — safe to call on every boot.
 */
export async function init(): Promise<void> {
  if (_client) return;
  const url = process.env.REDIS_URL;
  if (!url) {
    console.log("Redis: unavailable — caching disabled (REDIS_URL not set)");
    return;
  }
  const client = createClient({ url });
  try {
    await client.connect();
    await client.ping();
    _client = client as unknown as RedisLike;
    _healthy = true;
    console.log(`Redis: ready (${url.replace(/\/\/[^@]*@/, "//***@")})`);
  } catch (err) {
    console.error(
      "Redis: unavailable — caching disabled",
      err instanceof Error ? err.message : err,
    );
    // Abandon the broken client; subsequent ops check _healthy and no-op.
    client.quit().catch(() => {});
  }
}

/** JSON get; undefined on miss or when the cache is down. */
export async function get<T>(key: string): Promise<T | undefined> {
  if (!_healthy || !_client) return undefined;
  try {
    const raw = await _client.get(key);
    if (raw == null) return undefined;
    return JSON.parse(raw) as T;
  } catch (err) {
    console.warn(`[cache] get failed for ${key}:`, err instanceof Error ? err.message : err);
    return undefined;
  }
}

/** Batch JSON get (one `MGET`); preserves key order. */
export async function getMany<T>(keys: string[]): Promise<(T | undefined)[]> {
  if (!_healthy || !_client) return keys.map(() => undefined);
  try {
    const raws = await _client.mGet(keys);
    return raws.map((r) => (r == null ? undefined : (JSON.parse(r) as T)));
  } catch (err) {
    console.warn(`[cache] getMany failed:`, err instanceof Error ? err.message : err);
    return keys.map(() => undefined);
  }
}

/** JSON set with a TTL (in milliseconds). Best-effort. */
export async function set(key: string, value: unknown, ttlMs: number): Promise<void> {
  if (!_healthy || !_client) return;
  try {
    await _client.set(key, JSON.stringify(value), { PX: ttlMs });
  } catch (err) {
    console.warn(`[cache] set failed for ${key}:`, err instanceof Error ? err.message : err);
  }
}

/** Deletes a single key. Best-effort. */
export async function del(key: string): Promise<void> {
  if (!_healthy || !_client) return;
  try {
    await _client.del([key]);
  } catch (err) {
    console.warn(`[cache] del failed for ${key}:`, err instanceof Error ? err.message : err);
  }
}

// ── Rate-limit counters ─────────────────────────────────────────────────
// Unlike the read-through cache above, these fall back to in-process memory
// when Redis is down/unset — a silently disabled limiter would be a security
// hole. Single-process deploys are fully covered by the fallback; multi-
// process deploys get exact counts via the shared Redis window.

const _memCounters = new Map<string, { count: number; resetAt: number }>();

function memIncrWindow(key: string, windowMs: number): { count: number; resetInMs: number } {
  const now = Date.now();
  const entry = _memCounters.get(key);
  if (!entry || entry.resetAt <= now) {
    // Opportunistic prune so dead windows don't accumulate forever.
    if (_memCounters.size > 10_000) {
      for (const [k, v] of _memCounters) {
        if (v.resetAt <= now) _memCounters.delete(k);
      }
    }
    _memCounters.set(key, { count: 1, resetAt: now + windowMs });
    return { count: 1, resetInMs: windowMs };
  }
  entry.count += 1;
  return { count: entry.count, resetInMs: entry.resetAt - now };
}

/**
 * Atomic fixed-window counter (INCR + PEXPIRE on first hit). Returns the
 * hit count within the current window and how long until it resets.
 */
export async function incrWindow(
  key: string,
  windowMs: number,
): Promise<{ count: number; resetInMs: number }> {
  if (_healthy && _client) {
    try {
      const count = await _client.incr(key);
      if (count === 1) {
        await _client.pExpire(key, windowMs);
        return { count, resetInMs: windowMs };
      }
      const ttl = await _client.pTtl(key);
      // -1 (no expiry — shouldn't happen) / -2 (expired between calls):
      // treat as a fresh window rather than an infinite retry-after.
      const resetInMs = ttl > 0 ? ttl : windowMs;
      return { count, resetInMs };
    } catch (err) {
      console.warn(
        `[cache] incrWindow failed for ${key}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return memIncrWindow(key, windowMs);
}

// ── Namespaced helpers ───────────────────────────────────────────────────

export async function getUserProfileCached<T>(clerkId: string): Promise<T | undefined> {
  return get<T>(userKey(clerkId));
}

export async function getManyUserProfilesCached<T>(clerkIds: string[]): Promise<(T | undefined)[]> {
  return getMany<T>(clerkIds.map(userKey));
}

export async function cacheUserProfile(clerkId: string, profile: unknown): Promise<void> {
  await set(userKey(clerkId), profile, TTL_USER_MS);
}

export async function invalidateUser(clerkId: string): Promise<void> {
  await del(userKey(clerkId));
}

export async function getChatCached<T>(chatId: string): Promise<T | undefined> {
  return get<T>(chatKey(chatId));
}

export async function cacheChat(chatId: string, view: unknown): Promise<void> {
  await set(chatKey(chatId), view, TTL_CHAT_MS);
}

export async function invalidateChat(chatId: string): Promise<void> {
  // Busters the chat view AND every unread count for that chat (spec 11.1.2).
  await Promise.all([del(chatKey(chatId)), invalidateUnread(chatId)]);
}

export async function getUnreadCached<T>(chatId: string, clerkId: string): Promise<T | undefined> {
  return get<T>(unreadKey(chatId, clerkId));
}

export async function cacheUnread(chatId: string, clerkId: string, count: number): Promise<void> {
  const key = unreadKey(chatId, clerkId);
  await set(key, count, TTL_UNREAD_MS);
  if (!_healthy || !_client) return;
  try {
    // Track the key so a later invalidateUnread can find it without SCAN.
    await _client.sAdd(unreadSetKey(chatId), key);
  } catch (err) {
    console.warn(
      `[cache] sAdd failed for ${unreadSetKey(chatId)}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/** Busts every unread count for a chat via the per-chat membership set
 * (deterministic — no SCAN, so rehash flakiness can't skip keys). */
export async function invalidateUnread(chatId: string): Promise<void> {
  if (!_healthy || !_client) return;
  try {
    const members = await _client.sMembers(unreadSetKey(chatId));
    if (members.length > 0) await _client.del(members);
    await _client.del([unreadSetKey(chatId)]);
  } catch (err) {
    console.warn(
      `[cache] invalidateUnread failed for ${chatId}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/** Busts a single member's unread count for a chat (read-ack paths). */
export async function invalidateUnreadUser(chatId: string, clerkId: string): Promise<void> {
  const key = unreadKey(chatId, clerkId);
  await del(key);
  if (!_healthy || !_client) return;
  try {
    await _client.sRem(unreadSetKey(chatId), key);
  } catch (err) {
    console.warn(
      `[cache] sRem failed for ${unreadSetKey(chatId)}:`,
      err instanceof Error ? err.message : err,
    );
  }
}
