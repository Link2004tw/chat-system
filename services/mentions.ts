// @mention parsing for message content. Pure function; kept separate from
// the stores because it contains real domain logic (tokenization, whole-word
// matching, author/unknown self-exclusion).

/**
 * Parses `@username` / `@all` tokens out of raw message content and resolves
 * them against the room's current participants.
 *
 * - Whole-word, case-insensitive: `@bob,` mentions bob, `@bobbery` does not.
 * - `@all` sets `mentionAll` (no expansion — clients and push resolve it).
 * - Unknown / non-member usernames are dropped (stay plain text).
 * - The author can never be mentioned (self-mentions are dropped); a
 *   `@all` message is still marked `mentionAll` (others resolve it).
 */
export function parseMentions(
  content: string,
  participants: { userId: string; username: string }[],
  authorId: string,
): { mentions: { userId: string; username: string }[]; mentionAll: boolean } {
  const mentionAll = /(^|[^\w])@all([^\w]|$)/i.test(content);
  const byName = new Map(participants.map((p) => [p.username.toLowerCase(), p]));
  const seen = new Set<string>();
  const mentions: { userId: string; username: string }[] = [];
  const re = /@([A-Za-z0-9_]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const name = m[1];
    if (!name || name.toLowerCase() === "all") continue;
    // Whole-word guard: neither the char before nor after the token may be
    // a word char (`foo@bob` and `@bobbery` are not mentions of bob).
    const before = content[m.index - 1];
    if (before && /[A-Za-z0-9_]/.test(before)) continue;
    const after = content[m.index + m[0].length];
    if (after && /[A-Za-z0-9_]/.test(after)) continue;
    const hit = byName.get(name.toLowerCase());
    if (!hit || hit.userId === authorId || seen.has(hit.userId)) continue;
    seen.add(hit.userId);
    mentions.push({ userId: hit.userId, username: hit.username });
  }
  return { mentions, mentionAll };
}