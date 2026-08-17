// CouchDB-backed message service — cutover (phase 7). Thin delegate over
// `db/messages.store.ts`. The class API (method names + argument shapes) is
// unchanged so routes and WS plugins keep working.

import { messagesStore } from "../db/messages.store.js";
import type { MessageView } from "../db/messages.store.js";

export type PopulatedMessage = MessageView;

export interface CreateMessageInput {
  content: string;
  chatId: string;
  clerkUserId: string;
  contentType?: "text" | "image" | "file" | "video" | "audio" | "system";
  event?: "join" | "leave" | "kick" | "invite" | "room-update";
  replyToMessageId?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
  cloudinaryPublicId?: string | null;
  fileName?: string | null;
  caption?: string | null;
  /**
   * False for admin notices ("X updated the room", invites, kicks, role
   * changes) so they never become the chat's last message. Defaults to true.
   */
  bumpLastMessage?: boolean;
  /** Resolved @mentions (server-side); `mentionAll` when `@all` present. */
  mentions?: { userId: string; username: string }[];
  mentionAll?: boolean;
}

export interface EditMessageInput {
  messageId: string;
  newContent: string;
  clerkUserId: string;
  mentions?: { userId: string; username: string }[];
  mentionAll?: boolean;
}

export interface DeleteMessageInput {
  messageId: string;
  clerkUserId: string;
}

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

export class MessageService {
  // Get messages for a chat with pagination (newest first). Pass
  // [forUserId] to hide the caller's "delete for me" messages.
  async getMessages(
    chatId: string,
    limit: number = 50,
    before?: string,
    forUserId?: string,
  ): Promise<{
    messages: PopulatedMessage[];
    hasMore: boolean;
    nextCursor: string | null;
  }> {
    return messagesStore.getMessages(chatId, limit, before, forUserId);
  }

  async markDeletedForUser({ messageId, clerkUserId }: DeleteMessageInput) {
    return messagesStore.markDeletedForUser({ messageId, clerkUserId });
  }

  async getMediaMessages(chatId: string): Promise<PopulatedMessage[]> {
    return messagesStore.getMediaMessages(chatId);
  }

  async getMessageById(messageId: string): Promise<PopulatedMessage | null> {
    return messagesStore.getMessageById(messageId);
  }

  // Create and save a new message
  async createMessage(input: CreateMessageInput) {
    if (!input.content?.trim()) {
      throw new Error("Message content cannot be empty");
    }
    return messagesStore.createMessage(input);
  }

  async editMessage(input: EditMessageInput) {
    if (!input.newContent?.trim()) {
      throw new Error("Message content cannot be empty");
    }
    return messagesStore.editMessage(input);
  }

  async deleteMessage({ messageId, clerkUserId }: DeleteMessageInput) {
    return messagesStore.deleteMessage({ messageId, clerkUserId });
  }

  async softDeleteMessage({ messageId, clerkUserId }: DeleteMessageInput) {
    return messagesStore.softDeleteMessage({ messageId, clerkUserId });
  }
}
