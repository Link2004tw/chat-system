// Shared room-name validation for `POST /api/chats` and `PUT /chats/:chatId/name`.

export const MAX_ROOM_NAME_LENGTH = 50;

/**
 * Validates + normalizes a room name: a non-empty trimmed string of at most
 * [MAX_ROOM_NAME_LENGTH] characters with no newlines or control characters.
 * Returns the trimmed name, or null when invalid.
 */
export function normalizeRoomName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ROOM_NAME_LENGTH) return null;
  // eslint-disable-next-line no-control-regex -- deliberate: reject control characters in room names
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}