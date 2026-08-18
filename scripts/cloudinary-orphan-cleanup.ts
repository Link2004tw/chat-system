// Cloudinary orphan-cleanup: deletes media assets in the `chats/` folder that
// are no longer referenced by any message doc in CouchDB.
//
// Usage:
//   npx tsx scripts/cloudinary-orphan-cleanup.ts            # dry run (default)
//   npx tsx scripts/cloudinary-orphan-cleanup.ts --confirm  # actually delete
//
// Prereqs: CLOUDINARY_CLOUD_NAME/API_KEY/API_SECRET and COUCHDB_URL in .env.
// Safe by design: nothing is deleted unless --confirm is passed, and only
// assets under the `chats/` folder are ever touched. Deletes are best-effort
// and logged.

import "dotenv/config";
import cloudinary from "../lib/cloudinary.js";
import { couch, COUCH_DATABASES } from "../db/couch.js";

const FOLDER = "chats/";
const dryRun = !process.argv.includes("--confirm");

async function listChatAssets(): Promise<string[]> {
  const ids: string[] = [];
  let nextCursor: string | undefined;
  do {
    const page = await cloudinary.api.resources({
      type: "upload",
      prefix: FOLDER,
      max_results: 500,
      next_cursor: nextCursor,
    });
    for (const r of (page.resources ?? []) as Array<{ public_id?: string }>) {
      if (r.public_id) ids.push(r.public_id);
    }
    nextCursor = page.next_cursor as string | undefined;
  } while (nextCursor);
  return ids;
}

async function listReferencedIds(): Promise<Set<string>> {
  const refs = new Set<string>();
  const server = couch();
  for (const name of COUCH_DATABASES) {
    const db = server.db.use(name);
    let bookmark: string | undefined;
    do {
      const res = await db.find({
        selector: { cloudinaryPublicId: { $exists: true } },
        fields: ["cloudinaryPublicId"],
        limit: 2000,
        ...(bookmark ? { bookmark } : {}),
      });
      for (const d of res.docs as Array<{ cloudinaryPublicId?: string }>) {
        if (typeof d.cloudinaryPublicId === "string") {
          refs.add(d.cloudinaryPublicId);
        }
      }
      // CouchDB keeps returning the same terminal bookmark with an empty page
      // once the result set is exhausted — break on the empty page.
      if (res.docs.length === 0) break;
      bookmark = res.bookmark && res.bookmark !== "nil" ? res.bookmark : undefined;
    } while (bookmark);
  }
  return refs;
}

async function main() {
  if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.COUCHDB_URL) {
    console.error(
      "Missing CLOUDINARY_* / COUCHDB_URL — set them in .env first.",
    );
    process.exit(2);
  }
  if (dryRun) {
    console.log("DRY RUN — pass --confirm to actually delete assets.\n");
  }

  const [assets, refs] = await Promise.all([listChatAssets(), listReferencedIds()]);

  const orphans = assets.filter((id) => !refs.has(id)).sort();
  console.log(
    `Cloudinary assets in ${FOLDER}: ${assets.length}, referenced in CouchDB: ${refs.size}, orphans: ${orphans.length}`,
  );

  if (orphans.length === 0) {
    console.log("Nothing to clean up.");
    return;
  }
  for (const id of orphans) {
    console.log(`  ${dryRun ? "[would delete]" : "[deleting]"} ${id}`);
  }

  if (dryRun) return;

  // Batch delete (asset ids are unique under the chats/ folder). One failure
  // never aborts the loop.
  let ok = 0;
  let failed = 0;
  for (const id of orphans) {
    try {
      const res = await cloudinary.uploader.destroy(id, { resource_type: "auto" });
      if (res?.result === "ok" || res?.result === "not found") ok++;
      else {
        failed++;
        console.warn(`  destroy ${id} returned "${res?.result}"`);
      }
    } catch (err) {
      failed++;
      console.warn(`  destroy ${id} failed:`, err);
    }
  }
  console.log(`Deleted ${ok}/${orphans.length} orphaned assets (${failed} failed).`);
}

main().catch((err) => {
  console.error("Orphan cleanup crashed:", err);
  process.exit(1);
});