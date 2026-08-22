// Shared upload content guard used by BOTH upload paths — the REST
// /upload route and the WebSocket binary protocol — so they can't drift.
// Content type is always detected from the file's magic bytes, never from
// the client-declared MIME header/field.
import { fileTypeFromBuffer } from "file-type";

/** Content types the app may host, mapped to the Cloudinary resource_type.
 * Anything else (HTML, SVG, executables, unidentifiable blobs) is rejected —
 * prevents stored-XSS via the CDN and arbitrary-content hosting. Audio is
 * stored as `video` for streamable playback. */
const ALLOWED_CONTENT_TYPES = new Map<string, "image" | "video" | "raw">([
  ["image/jpeg", "image"],
  ["image/png", "image"],
  ["image/webp", "image"],
  ["image/gif", "image"],
  ["video/mp4", "video"],
  ["video/webm", "video"],
  ["video/quicktime", "video"],
  ["audio/mpeg", "video"],
  ["audio/ogg", "video"],
  ["audio/wav", "video"],
  ["audio/mp4", "video"],
  ["application/pdf", "raw"],
  ["application/zip", "raw"],
  ["application/x-tar", "raw"],
]);

export interface DetectedMediaType {
  /** Sniffed MIME type (authoritative). */
  mime: string;
  /** Cloudinary resource_type for the detected type. */
  resourceType: "image" | "video" | "raw";
}

/**
 * Detects a buffer's real content type from its magic bytes and allows it
 * only when it's on the allowlist. Returns null for disallowed /
 * unidentifiable content.
 */
export async function detectAllowedType(
  buffer: Buffer,
): Promise<DetectedMediaType | null> {
  const detected = await fileTypeFromBuffer(buffer);
  if (!detected) return null;
  const resourceType = ALLOWED_CONTENT_TYPES.get(detected.mime);
  if (!resourceType) return null;
  return { mime: detected.mime, resourceType };
}

/** Message `contentType` value for a sniffed MIME (media bubbles on clients). */
export function contentTypeForMime(mime: string): "image" | "audio" | "video" | "file" {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  return "file";
}
