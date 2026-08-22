/**
 * Short emoji label shown in chat lists for media messages without a
 * caption. Single source of truth — used by the chats store's preview
 * builder and the WS plugin's chat-list broadcast helper.
 */
export function mediaPreviewLabel(contentType?: string): string {
  switch (contentType) {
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
