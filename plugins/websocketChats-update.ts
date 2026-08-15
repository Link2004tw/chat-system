// src/plugins/websocketChatList.ts
import type { FastifyPluginAsync } from "fastify";
import websocket from "@fastify/websocket";
import { WebSocket } from "ws";
import { getOrCreateUserById } from "../services/user.service.js";
import { verifyToken } from "@clerk/fastify";
import { ChatService } from "../services/chat.service.js";

export type ChatListBroadcast =
  | NewMessageNotification
  | UnreadCountUpdate
  | ChatUpdated
  | ChatDeleted
  | SystemMessagePayload;

interface NewMessageNotification {
  type: "new-message";
  chatId: string;
  lastMessage: {
    content: string;
    caption?: string;
    contentType: "text" | "image" | "file" | "video" | "system";
    event?: "join" | "leave" | "kick" | "invite";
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
interface SystemMessagePayload {
  content: string;
  contentType: string;
  createdAt: number; // timestamp (ms)
}

const websocketChatListPlugin: FastifyPluginAsync = async (fastify) => {
  // ── WebSocket route for chat list updates ──
  fastify.get<{ Querystring: { token: string } }>(
    "/ws/chat-list",
    {
      websocket: true,
      preValidation: [
        async (request, reply) => {
          try {
            const token = request.query.token;
            if (!token) {
              throw new Error("Missing token");
            }

            const response = await verifyToken(token, {
              secretKey: process.env.CLERK_SECRET_KEY!,
            });

            // @ts-ignore
            request.clerkUserId = response.sub || response.userId;

            // @ts-ignore
            if (!request.clerkUserId) {
              throw new Error("Invalid token: no userId found");
            }
          } catch (err) {
            console.error("WS auth error:", err);
            throw fastify.httpErrors.unauthorized("Unauthorized");
          }
        },
      ],
    },
    async (socket: WebSocket, req) => {
      console.log("New chat list WS connection");

      // @ts-ignore
      const clerkUserId = req.clerkUserId;

      if (!clerkUserId) {
        socket.close(1008, "Missing clerkUserId");
        return;
      }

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
      const chatService = new ChatService();
      const userChats = await chatService.getUserChats(user.userId);

      for (const chat of userChats) {
        // You'll need to implement getUnreadCount in your ChatService
        const unreadCount = await chatService.getUnreadCountForUser(
          chat._id.toString(),
          user._id,
        );

        socket.send(
          JSON.stringify({
            type: "unread-update",
            chatId: chat._id.toString(),
            unreadCount,
          } satisfies ChatListBroadcast),
        );
      }

      // Handle incoming messages (e.g., mark as read)
      socket.on("message", async (raw) => {
        try {
          const data = JSON.parse(raw.toString()) as {
            type: "mark-read";
            chatId: string;
          };

          if (data.type === "mark-read") {
            // Mark chat as read for this user
            // await chatService.markChatAsRead(data.chatId, user._id);
            await chatService.makeAsRead(data.chatId, user._id);
            socket.send(
              JSON.stringify({
                type: "unread-update",
                chatId: data.chatId,
                unreadCount: 0,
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
