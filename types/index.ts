export interface User {
  uid: string;
  displayName?: string;
  email?: string;
  profilePicture?: string;
}
import { Types } from "mongoose";

export interface Message {
  id: string;
  text: string;
  userId: string;
  timestamp: number;
}
// src/types/message.types.ts

export interface PopulatedAuthor {
  _id: Types.ObjectId | string;
  username: string;
  profileImageUrl?: string;
}

export interface PopulatedMessage {
  _id: Types.ObjectId;
  content: string;
  author: PopulatedAuthor;
  chat: Types.ObjectId;
  createdAt: Date;
  isEdited?: boolean;
  // add other fields as needed
}

export type ChatListBroadcast =
  | NewMessageNotification
  | UnreadCountUpdate
  | ChatUpdated
  | ChatDeleted
  | KickedFromChat
  | InvitedFromChat
  | LeftChat
  | JoinRequest
  | JoinRequestUpdated
  | SystemMessagePayload
  | RoomUpdate;

interface NewMessageNotification {
  type: "new-message";
  chatId: string;
  lastMessage: {
    content: string;
    caption?: string;
    contentType: "text" | "image" | "file" | "video" | "system";
    mediaUrl?: string | null;
    author: {
      _id: string;
      username: string;
    };
    createdAt: number;
  };
  unreadCount: number;
}
interface UnreadCountUpdate {
  type: "unread-update";
  chatId: string;
  unreadCount: number;
}

interface ChatUpdated {
  type: "chat-updated";
  chatId: string;
  updatedAt: number;
}

interface ChatDeleted {
  type: "chat-deleted";
  chatId: string;
}

interface KickedFromChat {
  type: "kicked";
  chatId: string;
  systemMessage?: {
    content: string;
    contentType: "system";
    author?: { _id: string; username: string };
    createdAt: number;
  } | undefined;
}

interface InvitedFromChat {
  type: "invited";
  chatId: string;
  systemMessage?: {
    content: string;
    contentType: "system";
    author?: { _id: string; username: string };
    createdAt: number;
  } | undefined;
}

interface LeftChat {
  type: "leave-chat";
  chatId: string;
  systemMessage?: {
    content: string;
    contentType: "system";
    author?: { _id: string; username: string };
    createdAt: number;
  } | undefined;
}

interface JoinRequest {
  type: "join-request";
  chatId: string;
  user: {
    userId: string;
    username: string;
  };
}

interface JoinRequestUpdated {
  type: "join-request-updated";
  chatId: string;
  status: "accepted" | "rejected";
}

interface RoomUpdate {
  type: "room-update";
  chatId: string;
  updates: {
    name?: string;
    access?: "direct" | "private" | "public" | "protected";
    canSendMessages?: "everyone" | "admins";
    inviteCode?: string;
    roleChanged?: { userId: string; role: "admin" | "member" };
  };
}
interface SystemMessagePayload {
  content: string;
  contentType: string;
  createdAt: number; // timestamp (ms)
}

// src/types/fastify.d.ts
import { ChatService } from "../services/chat.service.js";
import { MessageService } from "../services/message.service.js";
import type { BroadcastMessage } from "../plugins/websocket.js";
import type { WebSocket } from "ws";

declare module "fastify" {
  interface FastifyInstance {
    chatService: ChatService;
    messageService: MessageService;
    broadcastToUser: (userId: string, payload: ChatListBroadcast) => void;
    broadcastToChat: (chatId: string, payload: BroadcastMessage) => void;
    userListClients: Map<string, Set<WebSocket>>;
  }

  // Optional: If you also want to type request.server in routes

  interface FastifyRequest {
    userId?: string;
    clerkUserId?: string;
  }
}
