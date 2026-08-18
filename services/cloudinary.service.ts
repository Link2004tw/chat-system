// src/services/cloudinary.service.ts (or similar)

import cloudinary from "../lib/cloudinary.js";
import streamifier from "streamifier";
type CloudinaryUploadResult = {
  url: string;
  public_id: string;
  //asset_id?: string;
};

export async function uploadToCloudinary(
  buffer: Buffer,
  options: {
    folder?: string;
    public_id?: string;
    resource_type?: "image" | "video" | "raw" | "auto";
  } = {},
): Promise<CloudinaryUploadResult> {
  const { folder = "chat", resource_type = "auto" } = options;

  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type,
        // you can add transformation, tags, etc.
      },
      (error, result) => {
        if (error) return reject(error);
        if (!result?.secure_url) return reject(new Error("No secure_url"));
        resolve({ url: result.secure_url, public_id: result.public_id });
      },
    );

    streamifier.createReadStream(buffer).pipe(uploadStream);
  });
}

/**
 * Maps a message contentType to the Cloudinary resource_type used at upload.
 * Audio is stored as `resource_type: "video"` for streamable playback, so a
 * destroy must use the same type or Cloudinary can't find the asset.
 */
function resourceTypeForContentType(
  contentType: string,
): "image" | "video" | "raw" | null {
  switch (contentType) {
    case "image":
      return "image";
    case "video":
    case "audio":
      return "video";
    case "file":
      return "raw";
    default:
      return null; // text (or unknown) carries no asset
  }
}

/** All chat uploads live under the `chats/` folder — refuse anything else. */
const CHATS_FOLDER_PREFIX = "chats/";

/**
 * Deletes a single Cloudinary asset. "Not found" counts as success (the
 * asset is already gone). Never throws — failures are logged so they can be
 * retried by the orphan-cleanup script.
 */
export async function deleteFromCloudinary(
  publicId: string,
  contentType: string,
): Promise<{ ok: boolean }> {
  const resourceType = resourceTypeForContentType(contentType);
  if (!resourceType) return { ok: true }; // no asset for text/unknown
  if (!publicId.startsWith(CHATS_FOLDER_PREFIX)) {
    console.warn(
      `[cloudinary] refusing to delete ${publicId} — outside the chats/ folder`,
    );
    return { ok: false };
  }
  try {
    const result = await cloudinary.uploader.destroy(publicId, {
      resource_type: resourceType,
    });
    // result.result is "ok" | "not found" | ...
    if (result?.result !== "ok" && result?.result !== "not found") {
      console.warn(
        `[cloudinary] destroy ${publicId} (${resourceType}) returned "${result?.result}"`,
      );
      return { ok: false };
    }
    console.log(`[cloudinary] deleted ${publicId} (${resourceType})`);
    return { ok: true };
  } catch (err) {
    console.warn(`[cloudinary] destroy ${publicId} failed:`, err);
    return { ok: false };
  }
}

/**
 * Deletes a batch of Cloudinary assets (each with its own contentType),
 * best-effort — one failure never blocks the rest.
 */
export async function deleteCloudinaryResources(
  assets: Array<{ publicId: string; contentType: string }>,
): Promise<{ ok: number; failed: number }> {
  let ok = 0;
  let failed = 0;
  for (const { publicId, contentType } of assets) {
    const { ok: success } = await deleteFromCloudinary(publicId, contentType);
    if (success) ok++;
    else failed++;
  }
  return { ok, failed };
}
