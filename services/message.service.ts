// Firestore-backed message service — cutover (phase 7). Thin delegate over
// `db/messages.store.ts`. The class API (method names + argument shapes) is
// unchanged so routes and WS plugins keep working.

import {
  createMessage as storeCreateMessage,
  deleteMessage as storeDeleteMessage,
  editMessage as storeEditMessage,
  getMediaMessages as storeGetMediaMessages,
  getMessages as storeGetMessages,
  markDeletedForUser as storeMarkDeletedForUser,
  softDeleteMessage as storeSoftDeleteMessage,
  type MessageView,
} from "../db/messages.store.js";

export type PopulatedMessage = MessageView;

export interface CreateMessageInput {
  content: string;
  chatId: string;
  clerkUserId: string;
  contentType?: "text" | "image" | "file" | "video" | "system";
  event?: "join" | "leave" | "kick" | "invite" | "room-update";
  replyToMessageId?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
  cloudinaryPublicId?: string | null;
  fileName?: string | null;
  caption?: string | null;
}

export interface EditMessageInput {
  messageId: string;
  newContent: string;
  clerkUserId: string;
}

export interface DeleteMessageInput {
  messageId: string;
  clerkUserId: string;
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
    return storeGetMessages(chatId, limit, before, forUserId);
  }

  async markDeletedForUser({ messageId, clerkUserId }: DeleteMessageInput) {
    return storeMarkDeletedForUser({ messageId, clerkUserId });
  }

  async getMediaMessages(chatId: string): Promise<PopulatedMessage[]> {
    return storeGetMediaMessages(chatId);
  }

  // Create and save a new message
  async createMessage(input: CreateMessageInput) {
    if (!input.content?.trim()) {
      throw new Error("Message content cannot be empty");
    }
    return storeCreateMessage(input);
  }

  async editMessage({ messageId, newContent, clerkUserId }: EditMessageInput) {
    if (!newContent?.trim()) {
      throw new Error("Message content cannot be empty");
    }
    return storeEditMessage({ messageId, newContent, clerkUserId });
  }

  async deleteMessage({ messageId, clerkUserId }: DeleteMessageInput) {
    return storeDeleteMessage({ messageId, clerkUserId });
  }

  async softDeleteMessage({ messageId, clerkUserId }: DeleteMessageInput) {
    return storeSoftDeleteMessage({ messageId, clerkUserId });
  }
}
