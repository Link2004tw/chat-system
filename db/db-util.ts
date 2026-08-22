// Shared helpers for the CouchDB stores (`db/*.store.ts`). The same tiny
// casters used to be re-declared in every store; they live here now.
// `isNotFound` stays in `db/schema.ts` next to the doc parsers that use it.

/** Whether a nano error is a 409 write conflict (RMW retry / duplicate insert). */
export function isConflict(err: unknown): boolean {
  const e = err as { statusCode?: number; error?: string };
  return e?.statusCode === 409 || e?.error === "conflict";
}

/**
 * Runs one RMW [attempt] up to three times, retrying only on CouchDB 409
 * write conflicts (another writer changed `_rev` between our read and our
 * insert). Non-conflict errors propagate immediately — not-found handling
 * and other semantics stay with the caller's attempt closure.
 *
 * On persistent conflict: throws `Could not update <label>: too many
 * conflicts`, unless [bestEffort] is set (writes like chat-list bumps that
 * may silently give up instead).
 */
export async function retryOnConflict<T>(
  label: string,
  attempt: () => Promise<T>,
  bestEffort = false,
): Promise<T | undefined> {
  for (let i = 0; i < 3; i++) {
    try {
      return await attempt();
    } catch (err) {
      if (!isConflict(err)) throw err;
      // Conflict → re-read and retry.
    }
  }
  if (bestEffort) return undefined;
  throw new Error(`Could not update ${label}: too many conflicts`);
}

/** Casts a nano doc to a plain record (nano types are generically typed). */
export function asRecord(doc: unknown): Record<string, unknown> {
  return doc as unknown as Record<string, unknown>;
}
