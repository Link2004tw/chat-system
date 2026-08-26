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
  | RoomUpdate
  | FriendRequestNotification
  | FriendRequestAcceptedNotification
  | FriendRequestCancelledNotification
  | FriendRequestDeclinedNotification
  | FriendRemovedNotification
  | DictionaryUpdateNotification;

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
    pictureUrl?: string;
    mutedByUser?: boolean;
    selfMutedUntil?: string | null;
    roleChanged?: { userId: string; role: "admin" | "member" };
    memberMuted?: { userId: string; mutedUntil: string };
    memberUnmuted?: { userId: string };
  };
}

interface SystemMessagePayload {
  content: string;
  contentType: string;
  createdAt: number; // timestamp (ms)
}

/** Friend removal — pushed to the REMOVED user so their friends list
 * refreshes (the remover updates locally). */
interface FriendRemovedNotification {
  type: "friend-removed";
  clerkId: string; // the user who removed them (the other party)
  username?: string; // the remover's username, for the notice
}

/** The other party in a friend request event, in the client's `ChatUser`
 * shape (`clerkId`, not the backend's `userId`). */
interface FriendUserRef {
  clerkId: string;
  username: string;
  profileImageUrl?: string;
}

/** Friend request sent — pushed to the RECIPIENT so they can refresh the
 * requests list and see who asked. */
interface FriendRequestNotification {
  type: "friend-request";
  requestId: string;
  from: FriendUserRef; // the sender
}

/** Request accepted — pushed to the ORIGINAL SENDER so they can refresh the
 * friends list and see who accepted. */
interface FriendRequestAcceptedNotification {
  type: "friend-request-accepted";
  requestId: string;
  from: FriendUserRef; // the acceptor
}

/** Request cancelled by its sender — pushed to the RECIPIENT so their
 * pending incoming tile disappears live (silent). */
interface FriendRequestCancelledNotification {
  type: "friend-request-cancelled";
  requestId: string;
  from: FriendUserRef; // the sender who cancelled
}

/** Request declined by its recipient — pushed to the ORIGINAL SENDER so
 * their pending outgoing tile disappears live (silent). */
interface FriendRequestDeclinedNotification {
  type: "friend-request-declined";
  requestId: string;
  from: FriendUserRef; // the recipient who declined
}

/** Dictionary updated — pushed to chat members so they re-fetch silently. */
interface DictionaryUpdateNotification {
  type: "dictionary-update";
  chatId: string;
  version: number;
}

declare module "fastify" {
  interface FastifyInstance {
    broadcastToUser: (userId: string, payload: ChatListBroadcast) => void;
    broadcastToChat: (chatId: string, payload: BroadcastMessage) => void;
    /** Force-closes a user's open /ws/chat sockets in one room. */
    closeSocketsFor: (chatId: string, clerkUserId: string) => void;
    chatService: ChatService;
    userListClients: Map<string, Set<WebSocket>>;
  }

  interface FastifyRequest {
    userId?: string;
    clerkUserId?: string;
  }
}
