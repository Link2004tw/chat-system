// CouchDB client (migration from Firestore — see COUCHDB_MIGRATION.md).
// Single lazy `nano` client reading `COUCHDB_URL` from the environment;
// `initCouch()` creates the 7 entity DBs (idempotent; 412 = already exists)
// and the Mango indexes the stores rely on. CouchDB is the sole datastore
// since the phase-7 cutover.

import nano from "nano";
import type { ServerScope } from "nano";

let _server: ServerScope | null = null;
let _failed: string | null = null;

/** The 7 entity databases, one per entity (see tasks.md "Target document model"). */
export const COUCH_DATABASES = [
  "chat_users",
  "chat_usernames",
  "chat_chats",
  "chat_members",
  "chat_messages",
  "chat_friendrequests",
  "chat_chatrequests",
] as const;

/** Mango indexes per DB, created idempotently in `initCouch()`. */
const COUCH_INDEXES: Record<string, { name: string; fields: string[] }[]> = {
  chat_users: [{ name: "by-username", fields: ["username"] }],
  chat_chats: [
    { name: "by-name", fields: ["name"] },
    { name: "by-access", fields: ["access"] },
    { name: "by-invite-code", fields: ["inviteCode"] },
  ],
  chat_messages: [
    { name: "by-chat-created", fields: ["chatId", "isDeleted", "createdAt", "_id"] },
    { name: "by-chat-time", fields: ["chatId", "createdAt"] },
    { name: "by-chat-content-type", fields: ["chatId", "contentType", "createdAt"] },
  ],
  chat_members: [{ name: "by-userId", fields: ["userId"] }],
  chat_friendrequests: [
    { name: "by-to-status", fields: ["to", "status"] },
    { name: "by-from-status", fields: ["from", "status"] },
  ],
  chat_chatrequests: [{ name: "by-chat-status", fields: ["chatId", "status", "createdAt"] }],
};

/** Whether `COUCHDB_URL` is configured. */
export function isCouchConfigured(): boolean {
  return !!process.env.COUCHDB_URL;
}

// ── Retry/backoff wrapper ───────────────────────────────────────────────
// Transient network failures (ngrok TLS drops, socket resets) surface from
// nano as plain Errors with NO `statusCode`; real HTTP responses always
// carry one (409 conflict, 404 not-found, 412 …). Only the former are
// retried, so the stores' conflict/not-found handling is untouched.

const RETRY_ATTEMPTS = 3; // 1 initial attempt + 2 retries
const RETRY_BASE_DELAY_MS = 250; // 250ms, 500ms, … (plus jitter)
const NANO_INVALID_PARAMS = "Invalid parameters"; // nano's param-error sentinel

function isRetryable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const e = err as { statusCode?: unknown };
  // Nano rejects with its shared sentinel for missing/invalid args — not
  // a network issue, so fail fast instead of burning retries.
  return e.statusCode === undefined && err.message !== NANO_INVALID_PARAMS;
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isRetryable(err) || attempt === RETRY_ATTEMPTS - 1) throw err;
      const delay = RETRY_BASE_DELAY_MS * 2 ** attempt + Math.random() * 100;
      console.warn(
        `[couch] network error, retrying in ${Math.round(delay)}ms ` +
          `(${attempt + 2}/${RETRY_ATTEMPTS}): ${err instanceof Error ? err.message : err}`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastErr;
}

/**
 * Proxy that retries every async method and wraps doc scopes handed out by
 * `use`/`scope`/`db.use`, so their methods get the same treatment. Non-
 * function properties (config, the doc scope's `server` back-reference)
 * pass through untouched.
 */
function wrapScope<T extends object>(scope: T): T {
  return new Proxy(scope, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "db" && value && typeof value === "object") {
        // The server scope's `db` object hands out doc scopes via `use`.
        return wrapScope(value as object);
      }
      if (typeof value !== "function") return value;
      const fn = value as (...args: unknown[]) => unknown;
      // `use`/`scope` build a fresh doc scope — wrap it on the way out.
      if (prop === "use" || prop === "scope") {
        return (dbName: string) => wrapScope(fn(dbName) as object);
      }
      return (...args: unknown[]) => withRetry(() => fn(...args) as Promise<unknown>);
    },
  });
}

/**
 * Returns the shared nano client, initializing lazily and wrapping the raw
 * server scope in the retry proxy. Throws when `COUCHDB_URL` is unset or
 * the URL is malformed.
 */
export function couch(): ServerScope {
  if (_server) return _server;
  if (_failed) throw new Error(_failed);

  const url = process.env.COUCHDB_URL;
  if (!url) {
    _failed = "COUCHDB_URL is not set (see .env.example)";
    throw new Error(_failed);
  }
  try {
    _server = wrapScope(nano(url) as object) as ServerScope;
    return _server;
  } catch (err) {
    _failed = err instanceof Error ? err.message : String(err);
    throw err;
  }
}

/**
 * Creates the 7 databases (ignoring 412 already-exists) and their Mango
 * indexes. Idempotent — safe to call on every boot.
 */
export async function initCouch(): Promise<void> {
  const server = couch();

  for (const name of COUCH_DATABASES) {
    try {
      await server.db.create(name);
    } catch (err) {
      const statusCode = (err as { statusCode?: number })?.statusCode;
      const error = (err as { error?: string })?.error;
      // 412 = already exists; "file_exists" is CouchDB's error name for it.
      if (statusCode !== 412 && error !== "file_exists") throw err;
    }
  }

  for (const [dbName, indexes] of Object.entries(COUCH_INDEXES)) {
    const db = server.db.use(dbName);
    for (const { name, fields } of indexes) {
      await db.createIndex({ name, index: { fields } });
    }
  }
}
