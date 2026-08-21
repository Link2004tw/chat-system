// CouchDB-backed chat service — cutover (phase 7). Thin delegate over
// `db/chats.store.ts` and `db/messages.store.ts`. The class API (method
// names + argument shapes) is unchanged so routes and WS plugins keep
// working; user references are Clerk IDs now (was Mongo ObjectIds).

import { chatsStore } from "../db/chats.store.js";
import { messagesStore } from "../db/messages.store.js";
import type { ChatView } from "../db/chats.store.js";

export class ChatService {
  // -------------------------
  // Get all chats a user is in
  // -------------------------
  async getUserChats(clerkUserId: string) {
    return chatsStore.getUserChats(clerkUserId);
  }

  // -------------------------
  // Create a new group chat
  // -------------------------
  async createGroupChat(
    id: string,
    name: string,
    participantIds: string[] = [],
    access: "public" | "private" | "protected" = "public",
    canSendMessages: "everyone" | "admins" = "everyone",
    description = "",
  ) {
    return chatsStore.createGroupChat({
      creatorId: id,
      name: name.trim(),
      memberIds: participantIds,
      access,
      canSendMessages,
      description: description.trim(),
    });
  }

  // -------------------------
  // Get chat by name
  // -------------------------
  async getChatByName(name: string) {
    return chatsStore.getChatByName(name);
  }

  // -------------------------
  // Get chat messages with pagination
  // -------------------------
  async getChatMessages(chatId: string, limit = 50, before?: string) {
    return messagesStore.getMessages(chatId, limit, before);
  }

  // -------------------------
  // Create a message
  // -------------------------
  async createMessage(
    clerkUserId: string,
    chatId: string,
    content: string,
    contentType: "text" | "image" | "file" | "system" = "text",
    event?: "join" | "leave" | "kick" | "invite" | "room-update",
    replyToMessageId?: string,
  ) {
    return messagesStore.createMessage({
      clerkUserId,
      chatId,
      content,
      contentType,
      ...(event ? { event } : {}),
      replyToMessageId: replyToMessageId || null,
    });
  }

  // -------------------------
  // Get or create DM chat
  // -------------------------
  async getOrCreateDM(userAId: string, userBId: string) {
    return chatsStore.getOrCreateDM(userAId, userBId);
  }

  async getOrCreateDMIds(userAId: string, userBId: string) {
    return chatsStore.getOrCreateDMIds(userAId, userBId);
  }

  // Get or create multiple DMs for a user with a list of friends
  async getOrCreateDMs(userId: string, friendIds: string[]): Promise<string[]> {
    return chatsStore.getOrCreateDMs(userId, friendIds);
  }

  async getChatById(chatId: string) {
    return chatsStore.getChatById(chatId);
  }

  isUserInChat(chat: ChatView, userId: string): boolean {
    return chatsStore.isUserInChat(chat, userId);
  }
  // -------------------------
  // Permission helpers
  // -------------------------
  isOwner(chat: ChatView, userId: string) {
    return chatsStore.isOwner(chat, userId);
  }

  isAdmin(chat: ChatView, userId: string) {
    return chatsStore.isAdmin(chat, userId);
  }

  canSendMessage(chat: ChatView, userId: string) {
    return chatsStore.canSendMessage(chat, userId);
  }

  // -------------------------
  // Get chat name by ID
  // -------------------------
  async getRoomName(chatId: string, viewerId?: string) {
    return chatsStore.getRoomName(chatId, viewerId);
  }

  async getUnreadCountForUser(chatId: string, id: string): Promise<number> {
    return chatsStore.getUnreadCountForUser(chatId, id);
  }

  async getUnreadMentionedCountForUser(chatId: string, id: string): Promise<number> {
    return chatsStore.getUnreadMentionedCountForUser(chatId, id);
  }

  async makeAsRead(chatId: string, userId: string) {
    return chatsStore.makeAsRead(chatId, userId);
  }

  async advanceReadCursor(chatId: string, clerkId: string, messageId: string, createdAt: string) {
    return chatsStore.advanceReadCursor(chatId, clerkId, messageId, createdAt);
  }

  // ── Route-facing helpers (phase 7) ────────────────────────────────────

  /** `/chats/all` shape for the chat list. */
  async getSummaries(clerkUserId: string) {
    return chatsStore.getChatSummaries(clerkUserId);
  }

  /** `/chats/search` — public/protected rooms matching a prefix. */
  async search(q: string, clerkUserId: string) {
    return chatsStore.searchChats(q, clerkUserId);
  }

  async joinChat(chatId: string, clerkUserId: string) {
    return chatsStore.addMember(chatId, clerkUserId, "member");
  }

  async leaveChat(chatId: string, clerkUserId: string) {
    return chatsStore.removeMember(chatId, clerkUserId);
  }

  async promoteMember(chatId: string, clerkUserId: string) {
    return chatsStore.setMemberRole(chatId, clerkUserId, "owner");
  }

  /** Sets a member's role (owner only; e.g. member <-> admin). */
  async setRole(chatId: string, targetUserId: string, role: "admin" | "member") {
    return chatsStore.setMemberRole(chatId, targetUserId, role);
  }

  async setChatName(chatId: string, name: string) {
    return chatsStore.renameChat(chatId, name);
  }

  async setChatAccess(
    chatId: string,
    access: "private" | "public" | "protected",
    inviteCode?: string,
  ) {
    return chatsStore.updateChatAccess(chatId, access, inviteCode);
  }

  async setChatSendPolicy(chatId: string, canSendMessages: "everyone" | "admins") {
    return chatsStore.updateChatSendPolicy(chatId, canSendMessages);
  }

  async setChatPicture(chatId: string, pictureUrl: string) {
    return chatsStore.updateChatPicture(chatId, pictureUrl);
  }

  async setChatDescription(chatId: string, description: string) {
    return chatsStore.updateChatDescription(chatId, description);
  }

  async destroyChat(chatId: string) {
    return chatsStore.deleteChat(chatId);
  }

  async sharedRoomCount(a: string, b: string) {
    return chatsStore.getSharedRoomCount(a, b);
  }
}
