// Global Fastify augmentation: decorations made by server.ts / plugins and
// request fields attached by WS preValidation. Module augmentation is global
// (picked up via tsconfig's `**/*.ts`), so nothing imports this file.

import type { BroadcastMessage } from "../plugins/websocket.js";
import type { ChatService } from "../services/chat.service.js";
import type { WebSocket } from "ws";

/** Chat-list WS payloads (see plugins/websocketChats-update.ts). */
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
    contentType: "text" | "image" | "file" | "video" | "audio" | "system";
    mediaUrl?: string | null;
    author: {
      _id: string;
      username: string;
    };
    createdAt: number;
  };
  unreadCount: number;
  mentionedCount?: number;
}

interface UnreadCountUpdate {
  type: "unread-update";
  chatId: string;
  unreadCount: number;
  mentionedCount?: number;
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
  systemMessage?:
    | {
        content: string;
        contentType: "system";
        author?: { _id: string; username: string };
        createdAt: number;
      }
    | undefined;
}

interface InvitedFromChat {
  type: "invited";
  chatId: string;
  systemMessage?:
    | {
        content: string;
        contentType: "system";
        author?: { _id: string; username: string };
        createdAt: number;
      }
    | undefined;
}

interface LeftChat {
  type: "leave-chat";
  chatId: string;
  systemMessage?:
    | {
        content: string;
        contentType: "system";
        author?: { _id: string; username: string };
        createdAt: number;
      }
    | undefined;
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

declare module "fastify" {
  interface FastifyInstance {
    broadcastToUser: (userId: string, payload: ChatListBroadcast) => void;
    broadcastToChat: (chatId: string, payload: BroadcastMessage) => void;
    chatService: ChatService;
    userListClients: Map<string, Set<WebSocket>>;
  }

  interface FastifyRequest {
    userId?: string;
    clerkUserId?: string;
  }
}
