// Pure helpers for the per-chat WebSocket plugin (`/ws/chat`): mapping
// upload errors to user-safe reasons and building chat-list previews.

/**
 * Maps a Cloudinary / network error to a short, user-safe reason. The
 * Cloudinary SDK error carries `http_code`/`code` for API rejections and
 * `code` for network failures; plain messages pass through.
 */
export function uploadFailureReason(err: unknown, fallback: string): string {
  const e = err as { http_code?: unknown; statusCode?: unknown; code?: string; message?: string };
  const httpCode =
    typeof e?.http_code === "number"
      ? e.http_code
      : typeof e?.statusCode === "number"
        ? e.statusCode
        : null;
  if (httpCode === 400) return "the file type or content was rejected";
  if (httpCode === 401 || httpCode === 403)
    return "the image service rejected the request (credentials?)";
  if (httpCode === 404) return "the upload destination was not found";
  if (e?.code === "ENOTFOUND" || e?.code === "ETIMEDOUT" || e?.code === "ECONNRESET")
    return "a network error occurred while uploading";
  if (typeof e?.message === "string" && e.message.trim()) return e.message.trim();
  return fallback;
}

/**
 * Chat-list preview text for a created message: text is shown verbatim;
 * media shows its caption or a short label (mirrors the /chats/all
 * preview), never the raw upload URL.
 */
export function chatListPreview(message: {
  contentType?: string;
  content: string;
  caption?: string | null;
}): string {
  if (message.contentType === "text" || message.contentType === "system") {
    return message.content;
  }
  if (message.caption?.trim()) return message.caption;
  switch (message.contentType) {
    case "image":
      return "📷 Photo";
    case "video":
      return "🎬 Video";
    case "audio":
      return "🎵 Audio";
    case "file":
      return "📎 File";
    default:
      return "📎 Attachment";
  }
}

/** Raw media URL for chat-list previews (null for text/system). */
export function chatListMediaUrl(message: {
  contentType?: string;
  content: string;
}): string | null {
  if (message.contentType === "text" || message.contentType === "system") {
    return null;
  }
  return message.content;
}
