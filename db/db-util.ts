// Shared helpers for the CouchDB stores (`db/*.store.ts`). The same tiny
// casters used to be re-declared in every store; they live here now.
// `isNotFound` stays in `db/schema.ts` next to the doc parsers that use it.

/** Whether a nano error is a 409 write conflict (RMW retry / duplicate insert). */
export function isConflict(err: unknown): boolean {
  const e = err as { statusCode?: number; error?: string };
  return e?.statusCode === 409 || e?.error === "conflict";
}

/** Casts a nano doc to a plain record (nano types are generically typed). */
export function asRecord(doc: unknown): Record<string, unknown> {
  return doc as unknown as Record<string, unknown>;
}
