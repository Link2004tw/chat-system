// Image-URL validation for fields that are persisted and later rendered by
// clients (chat room picture, user profile avatar). Only http(s) URLs are
// accepted — everything else (javascript:, file:, data:, ftp:, ...) is
// rejected so a junk or hostile value can never be stored or broadcast.

/** Max length for a persisted image URL (long data: payloads are excluded by the scheme check anyway). */
const MAX_IMAGE_URL_LENGTH = 2048;

/**
 * True when `value` is an empty string (callers use "" to clear an image)
 * or a well-formed http(s) URL.
 */
export function isValidImageUrl(value: string): boolean {
  if (value === "") return true;
  if (value.length > MAX_IMAGE_URL_LENGTH) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}