// Shared helpers for the CouchDB migration (tasks.md Phase 1).
//
// `resetCouch()` mirrors what the Firestore smoke scripts do with
// `recursiveDelete`: wipe every data document in each entity DB so a smoke
// run starts from a clean slate. Design docs (`_design/…`, the Mango index
// definitions) are preserved so the indexes survive a reset.

import { couch, COUCH_DATABASES } from "./couch.js";

/**
 * Bulk-deletes all data documents in each entity DB (design docs kept).
 */
export async function resetCouch(): Promise<void> {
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
