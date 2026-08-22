// Shared helpers for the CouchDB migration (tasks.md Phase 1).
//
// `resetCouch()` mirrors what the Firestore smoke scripts do with
// `recursiveDelete`: wipe every data document in each entity DB so a smoke
// run starts from a clean slate. Design docs (`_design/…`, the Mango index
// definitions) are preserved so the indexes survive a reset.

import { couch, COUCH_DATABASES } from "./couch.js";

/** Hosts considered "local throwaway" — a wipe is always safe against these. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * `resetCouch()` bulk-deletes EVERY data doc in all 7 entity DBs. A bug in
 * caller env (COUCHDB_URL pointing at a shared/remote DB) once wiped a live
 * dev DB, so this is now a hard guard: it refuses to run unless the target is
 * a localhost host. Intentionally resetting a REMOTE throwaway (e.g. your own
 * tunneled instance) requires the explicit escape hatch:
 *
 *   COUCH_RESET_ALLOW_REMOTE=1 npx tsx scripts/smoke-*.ts
 */
function assertLocalResetTarget(): void {
  if (process.env.COUCH_RESET_ALLOW_REMOTE === "1") return;
  const url = process.env.COUCHDB_URL ?? "";
  let hostname = "";
  try {
    hostname = new URL(url).hostname;
  } catch {
    // Unparseable COUCHDB_URL — keep the "" sentinel below.
  }
  if (hostname && !LOCAL_HOSTS.has(hostname)) {
    throw new Error(
      `resetCouch() refuses to wipe a non-local CouchDB (host "${hostname}"). ` +
        `Point COUCHDB_URL at a localhost throwaway DB, or set ` +
        `COUCH_RESET_ALLOW_REMOTE=1 to force (use at your own risk).`,
    );
  }
}

/**
 * Bulk-deletes all data documents in each entity DB (design docs kept).
 */
export async function resetCouch(): Promise<void> {
  assertLocalResetTarget();
  const server = couch();

  for (const name of COUCH_DATABASES) {
    const db = server.db.use(name);
    const { rows } = await db.list({ include_docs: true, limit: 10000 });
    const deletes = rows
      .filter((r) => !r.id.startsWith("_design/"))
      .map((r) => ({
        _id: r.id,
        _rev: (r.doc as { _rev?: string } | undefined)?._rev ?? "",
        _deleted: true,
      }))
      .filter((d) => d._rev.length > 0);

    if (deletes.length > 0) {
      await db.bulk({ docs: deletes });
    }
  }
}
