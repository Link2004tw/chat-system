// src/plugins/websocketChatList.ts
import type { FastifyPluginAsync } from "fastify";
import { WebSocket } from "ws";
import { getOrCreateUserById } from "../services/user.service.js";
import { clerkWsAuth } from "./ws-auth.js";
import { chatsStore } from "../db/chats.store.js";
import { FrameRateLimiter, tryAcquireSocket, releaseSocket } from "./websocket/rate-limit.js";

export type ChatListBroadcast =
  | NewMessageNotification
  | UnreadCountUpdate
  | ChatUpdated
  | ChatDeleted
  | SystemMessagePayload
  | DictionaryUpdateNotification;

interface NewMessageNotification {
  type: "new-message";
  chatId: string;
  lastMessage: {
    content: string;
    caption?: string;
    contentType: "text" | "image" | "file" | "video" | "audio" | "system";
    event?: "join" | "leave" | "kick" | "invite";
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
interface SystemMessagePayload {
  content: string;
  contentType: string;
  createdAt: number; // timestamp (ms)
}

interface DictionaryUpdateNotification {
  type: "dictionary-update";
  chatId: string;
  version: number;
}

const websocketChatListPlugin: FastifyPluginAsync = async (fastify) => {
  // ── WebSocket route for chat list updates ──
  fastify.get(
    "/ws/chat-list",
    {
      websocket: true,
      preValidation: [clerkWsAuth(fastify)],
    },
    async (socket: WebSocket, req) => {
      console.log("New chat list WS connection");

      const clerkUserId = req.clerkUserId;

      if (!clerkUserId) {
        socket.close(1008, "Missing clerkUserId");
        return;
      }

      // M6: same per-user socket cap and per-socket frame budget as `/ws/chat`.
      if (!tryAcquireSocket(clerkUserId, socket)) {
        socket.close(1008, "Too many connections");
        return;
      }
      const textLimiter = new FrameRateLimiter();

      // Get current user
      const user = await getOrCreateUserById(clerkUserId);
      if (!user) {
        socket.close(1008, "User not found");
        return;
      }

      // Add this connection to the user's client set
      if (!fastify.userListClients.has(clerkUserId)) {
        fastify.userListClients.set(clerkUserId, new Set());
      }
      fastify.userListClients.get(clerkUserId)!.add(socket);

      console.log(`User ${user.username} connected to chat list updates`);

      // Send initial connection confirmation
      socket.send(
        JSON.stringify({
          type: "connected",
          message: "Connected to chat list updates",
        }),
      );

      // Optional: Send initial unread counts for all chats
      const userChats = await chatsStore.getUserChats(user.userId);

      for (const chat of userChats) {
        const [unreadCount, mentionedCount] = await Promise.all([
          chatsStore.getUnreadCountForUser(chat._id.toString(), user.userId),
          chatsStore.getUnreadMentionedCountForUser(chat._id.toString(), user.userId),
        ]);

        socket.send(
          JSON.stringify({
            type: "unread-update",
            chatId: chat._id.toString(),
            unreadCount,
            mentionedCount,
          } satisfies ChatListBroadcast),
        );
      }

      // Handle incoming messages (e.g., mark as read)
      socket.on("message", async (raw) => {
        try {
          if (!textLimiter.allow()) {
            socket.close(1008, "Rate limit exceeded");
            return;
          }

          const data = JSON.parse(raw.toString()) as {
            type: "mark-read";
            chatId: string;
          };

          if (data.type === "mark-read") {
            // Mark chat as read for this user
            await chatsStore.makeAsRead(data.chatId, user.userId);
            socket.send(
              JSON.stringify({
                type: "unread-update",
                chatId: data.chatId,
                unreadCount: 0,
                mentionedCount: 0,
              } satisfies ChatListBroadcast),
            );
          }
        } catch (err: any) {
          console.error("Chat list WS message error:", err);
          socket.send(
            JSON.stringify({
              type: "error",
              text: err.message || "Invalid action",
            }),
          );
        }
      });

      // ── Cleanup on close ──
      socket.on("close", () => {
        releaseSocket(clerkUserId, socket);
        const clients = fastify.userListClients.get(clerkUserId);
        if (clients) {
          clients.delete(socket);
          if (clients.size === 0) {
            fastify.userListClients.delete(clerkUserId);
          }
        }
        console.log(`User ${user.username} disconnected from chat list`);
      });
    },
  );

  // Graceful shutdown
  fastify.addHook("onClose", () => {
    for (const clients of fastify.userListClients.values()) {
      for (const client of clients) client.close();
    }
    fastify.userListClients.clear();
  });
};

export default websocketChatListPlugin;
