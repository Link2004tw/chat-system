// Firestore-backed chat service — cutover (phase 7). Thin delegate over
// `db/chats.store.ts` and `db/messages.store.ts`. The class API (method
// names + argument shapes) is unchanged so routes and WS plugins keep
// working; user references are Clerk IDs now (was Mongo ObjectIds).

import {
  addMember,
  canSendMessage as storeCanSendMessage,
  createGroupChat as storeCreateGroupChat,
  deleteChat,
  getChatById,
  getChatByName,
  getChatSummaries,
  getOrCreateDM,
  getOrCreateDMIds,
  getOrCreateDMs,
  getRoomName,
  getSharedRoomCount,
  getUnreadCountForUser,
  getUserChats,
  isAdmin as storeIsAdmin,
  isOwner as storeIsOwner,
  isUserInChat as storeIsUserInChat,
  makeAsRead,
  removeMember,
  renameChat,
  searchChats,
  setMemberRole,
  updateChatAccess,
  updateChatSendPolicy,
  type ChatView,
} from "../db/chats.store.js";
import { createMessage as storeCreateMessage } from "../db/messages.store.js";

export class ChatService {
  // -------------------------
  // Get all chats a user is in
  // -------------------------
  async getUserChats(clerkUserId: string) {
    return getUserChats(clerkUserId);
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
  ) {
    return storeCreateGroupChat({
      creatorId: id,
      name: name.trim(),
      memberIds: participantIds,
      access,
      canSendMessages,
    });
  }

  // -------------------------
  // Get chat by name
  // -------------------------
  async getChatByName(name: string) {
    return getChatByName(name);
  }

  // -------------------------
  // Get chat messages with pagination
  // -------------------------
  async getChatMessages(chatId: string, limit = 50, before?: string) {
    const { getMessages } = await import("../db/messages.store.js");
    return getMessages(chatId, limit, before);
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
    return storeCreateMessage({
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
    return getOrCreateDM(userAId, userBId);
  }

  async getOrCreateDMIds(userAId: string, userBId: string) {
    return getOrCreateDMIds(userAId, userBId);
  }

  // Get or create multiple DMs for a user with a list of friends
  async getOrCreateDMs(userId: string, friendIds: string[]): Promise<string[]> {
    return getOrCreateDMs(userId, friendIds);
  }

  async getChatById(chatId: string) {
    return getChatById(chatId);
  }

  isUserInChat(chat: ChatView, userId: string): boolean {
    return storeIsUserInChat(chat, userId);
  }
  // -------------------------
  // Permission helpers
  // -------------------------
  isOwner(chat: ChatView, userId: string) {
    return storeIsOwner(chat, userId);
  }

  isAdmin(chat: ChatView, userId: string) {
    return storeIsAdmin(chat, userId);
  }

  canSendMessage(chat: ChatView, userId: string) {
    return storeCanSendMessage(chat, userId);
  }

  // -------------------------
  // Get chat name by ID
  // -------------------------
  async getRoomName(chatId: string, viewerId?: string) {
    return getRoomName(chatId, viewerId);
  }

  async getUnreadCountForUser(chatId: string, id: string): Promise<number> {
    return getUnreadCountForUser(chatId, id);
  }

  async makeAsRead(chatId: string, userId: string) {
    return makeAsRead(chatId, userId);
  }

  // ── Route-facing helpers (phase 7) ────────────────────────────────────

  /** `/chats/all` shape for the chat list. */
  async getSummaries(clerkUserId: string) {
    return getChatSummaries(clerkUserId);
  }

  /** `/chats/search` — public/protected rooms matching a prefix. */
  async search(q: string, clerkUserId: string) {
    return searchChats(q, clerkUserId);
  }

  async joinChat(chatId: string, clerkUserId: string) {
    return addMember(chatId, clerkUserId, "member");
  }

  async leaveChat(chatId: string, clerkUserId: string) {
    return removeMember(chatId, clerkUserId);
  }

  async promoteMember(chatId: string, clerkUserId: string) {
    return setMemberRole(chatId, clerkUserId, "owner");
  }

  /** Sets a member's role (owner only; e.g. member <-> admin). */
  async setRole(
    chatId: string,
    targetUserId: string,
    role: "admin" | "member",
  ) {
    return setMemberRole(chatId, targetUserId, role);
  }

  async setChatName(chatId: string, name: string) {
    return renameChat(chatId, name);
  }

  async setChatAccess(
    chatId: string,
    access: "private" | "public" | "protected",
    inviteCode?: string,
  ) {
    return updateChatAccess(chatId, access, inviteCode);
  }

  async setChatSendPolicy(
    chatId: string,
    canSendMessages: "everyone" | "admins",
  ) {
    return updateChatSendPolicy(chatId, canSendMessages);
  }

  async destroyChat(chatId: string) {
    return deleteChat(chatId);
  }

  async sharedRoomCount(a: string, b: string) {
    return getSharedRoomCount(a, b);
  }
}
