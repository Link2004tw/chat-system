# Cloudinary media cleanup

Media is uploaded to the `chats/<chatId>/` Cloudinary folder. Assets are
removed automatically when a media **message is hard-deleted** (REST
`DELETE /chats/:chatId/messages/:messageId`) or when a **chat is deleted**
(best-effort; failures are logged).

Anything left over (upload failed after Cloudinary succeeded, interrupted
deletes, etc.) can be swept with the orphan-cleanup script:

```
npx tsx scripts/cloudinary-orphan-cleanup.ts            # dry run (default)
npx tsx scripts/cloudinary-orphan-cleanup.ts --confirm  # delete orphans
```

It compares assets in the `chats/` folder against every `cloudinaryPublicId`
referenced in CouchDB and removes the unreferenced ones. Requires
`CLOUDINARY_CLOUD_NAME`/`CLOUDINARY_API_KEY`/`CLOUDINARY_API_SECRET` and
`COUCHDB_URL` in `.env`. Schedule it externally (e.g. cron) — nothing runs at
boot.
