// src/plugins/websocketChat.ts
import type { FastifyPluginAsync } from "fastify";
import { WebSocket } from "ws";
import {
  MessageService,
  type PopulatedMessage,
} from "../services/message.service.js";
import { getOrCreateUserById } from "../services/user.service.js";
import { verifyToken } from "@clerk/fastify";
import { uploadToCloudinary } from "../services/cloudinary.service.js";
import { ChatService } from "../services/chat.service.js";
import { broadcastToChat, chatClients } from "../utils/broadcast.js";

const messageService = new MessageService();

export type BroadcastMessage =
  | ChatMessageBroadcast
  | MessageEditBroadcast
  | MessageDeleteBroadcast
  | SystemBroadcast
  | TypingBroadcast
  | PresenceBroadcast;

interface ChatMessageBroadcast {
  type: "message";
  messageId: string;
  content: string;
  contentType: "text" | "image" | "file" | "video" | "system";
  event?: "join" | "leave" | "kick" | "invite";
  author: {
    _id: string;
    username: string;
    profileImageUrl?: string;
    userId: string;
  };
  createdAt: number;
  replyTo?: string | null;
  fileName?: string;
  mimeType?: string;
  caption?: string | null;
}

interface MessageEditBroadcast {
  type: "edit";
  messageId: string;
  content: string;
  isEdited: true;
}

interface MessageDeleteBroadcast {
  type: "delete";
  messageId: string;
}

interface SystemBroadcast {
  type: "join" | "leave" | "system" | "first-start" | "kick" | "invite" | "room-update";
  text: string;
  createdAt?: number;
}
interface TypingBroadcast {
  type: "typing";
  userId: string;
  username: string;
}
interface PresenceBroadcast {
  type: "presence";
  userId: string;
  username: string;
  status: "online" | "offline";
}

declare module "fastify" {
  interface FastifyInstance {
    broadcastToChat: (chatId: string, payload: BroadcastMessage) => void;
    chatClients: Map<string, Set<WebSocket>>;
    chatPresence: Map<
      string, // chatId
      Map<
        string, // userId
        {
          userId: string;
          username: string;
        }
      >
    >;
  }
}
interface PresenceUser {
  userId: string;
  username: string;
}

const websocketChatPlugin: FastifyPluginAsync = async (fastify) => {
  //const chatClients = new Map<string, Set<WebSocket>>();
  //fastify.decorate("chatClients", chatClients);
  fastify.decorate("chatClients", chatClients);
  fastify.decorate("broadcastToChat", broadcastToChat);

  fastify.decorate(
    "chatPresence",
    new Map<
      string, // chatId
      Map<string, PresenceUser> // userId → user
    >(),
  );

  // fastify.decorate(
  //   "broadcastToChat",
  //   (chatId: string, payload: BroadcastMessage) => {
  //     const json = JSON.stringify(payload);
  //     const clients = chatClients.get(chatId);

  //     if (clients) {
  //       for (const client of clients) {
  //         if (client.readyState === WebSocket.OPEN) {
  //           client.send(json);
  //         }
  //       }
  //     }
  //   },
  // );
  // ── WebSocket route ──
  fastify.get<{ Querystring: { token: string; chatId: string } }>(
    "/ws/chat",
    {
      websocket: true,
      preValidation: [
        async (request, reply) => {
          //console.log("WS preValidation hit");
          try {
            const token = request.query.token;
            if (!token) {
              //  console.log("Missing token");
              throw new Error("Missing token");
            }
            //console.log("Verifying token...");

            // Verify token and extract userId
            const response = await verifyToken(token, {
              secretKey: process.env.CLERK_SECRET_KEY!,
            });

            //console.log("Token verified");
            //console.log("response from verifyToken", response);

            // Store userId in request for later use
            // @ts-ignore - adding custom property
            request.clerkUserId = response.sub || response.userId;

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
      console.log("New WS connection");
      const url = new URL(req.url, `http://${req.headers.host}`);
      const chatId = url.searchParams.get("chatId");

      // @ts-ignore - accessing custom property set in preValidation
      const clerkUserId = req.clerkUserId;

      //const clerkUserId = url.searchParams.get('clerkUserId');

      if (!chatId || !clerkUserId) {
        socket.close(1008, "Missing chatId or clerkUserId");
        return;
      }

      // Get current user
      const user = await getOrCreateUserById(clerkUserId);
      if (!user) {
        socket.close(1008, "User not found");
        return;
      }
      const username = user.username || "Anonymous";

      const chatService = new ChatService();
      const chat = await chatService.getChatById(chatId);
      if (
        chat?.access === "private" &&
        !chat.participants.some((p) => p.user.equals(user._id))
      ) {
        socket.close(1008, "Access denied to this chat");
      }
      const participant = chat.participants.find(
        (p) => p.user.userId === clerkUserId,
      );

      if (!chatClients.has(chatId))
        // Join chat room
        chatClients.set(chatId, new Set());

      chatClients.get(chatId)!.add(socket);
      if (!fastify.chatPresence.has(chatId)) {
        fastify.chatPresence.set(chatId, new Map());
      }

      const presence = fastify.chatPresence.get(chatId)!;
      const wasOffline = !presence.has(clerkUserId);

      presence.set(clerkUserId, {
        userId: clerkUserId,
        username,
      });

      if (wasOffline) {
        fastify.broadcastToChat(chatId, {
          type: "presence",
          userId: clerkUserId,
          username,
          status: "online",
        });
      }
      for (const user of presence.values()) {
        socket.send(
          JSON.stringify({
            type: "presence",
            userId: user.userId,
            username: user.username,
            status: "online",
          }),
        );
      }

      // ── Send message history (fully typed!) ──
      const { messages: history }: { messages: PopulatedMessage[] } =
        await messageService.getMessages(chatId, 50);
      //console.log(history);
      for (const msg of history) {
        socket.send(
          JSON.stringify({
            type: "message",
            messageId: msg._id.toString(),
            content: msg.content,
            author: {
              _id: msg.author?._id.toString(),
              username: msg.author?.username,
              profileImageUrl: msg.author?.profileImageUrl,
              userId: msg.author.userId ? msg.author.userId : "unknown",
            },
            createdAt: new Date(msg.createdAt).getTime(),
            isEdited: msg.isEdited || false,
            contentType: msg.contentType,
            fileName: msg?.fileName,
            mimeType: msg?.mimeType,
            fileSize: msg?.fileSize,
            replyTo: msg.replyTo ? msg.replyTo.toString() : null,
            caption: msg.caption || null,
          } satisfies BroadcastMessage),
        );
      }

      // Notify others about join
      fastify.broadcastToChat(chatId, {
        type: "join",
        text: `${username} joined the chat`,
      });

      socket.send(JSON.stringify({ type: "system", text: "Welcome!" }));

      let pendingFile: {
        name: string;
        size: number;
        mime: string;
        replyTo: string | null;
        chunks: Buffer[];
        receivedBytes: number;
        caption: string | null;
      } | null = null;

      // ── Handle incoming messages ──
      socket.on("message", async (raw, isBinary) => {
        try {
          if (!isBinary) {
            const text = raw.toString();
            //let data: any;
            const data = JSON.parse(raw.toString()) as {
              type:
                | "message"
                | "edit"
                | "delete"
                | "file-start"
                | "file-progress"
                | "typing";
              content?: string;
              messageId?: string;
              newContent?: string;
              contentType: "text" | "image" | "file";
              replyTo?: string;
              caption?: string;
            };

            if (data.type === "file-start") {
              // Validate
              if (
                typeof data.name !== "string" ||
                typeof data.size !== "number" ||
                data.size <= 0 ||
                typeof data.mime !== "string"
              ) {
                socket.send(
                  JSON.stringify({ type: "error", text: "Bad file metadata" }),
                );
                return;
              }

              pendingFile = {
                name: data.name,
                size: data.size,
                mime: data.mime,
                replyTo: data.replyTo ?? null,
                chunks: [],
                receivedBytes: 0,
                caption: data.caption || null,
              };

              socket.send(
                JSON.stringify({ type: "file-ack", status: "started" }),
              );
              return;
            }

            switch (data.type) {
              case "message": {
                if (typeof data.content !== "string" || !data.content.trim())
                  return;

                const createdMessage: PopulatedMessage =
                  await messageService.createMessage({
                    content: data.content!,
                    chatId: chatId!,
                    clerkUserId: clerkUserId!, // Use the authenticated user's ID
                    contentType: data.contentType!,
                    replyToMessageId: data.replyTo || null,
                  });
                console.log(createdMessage);

                const broadcastPayload: BroadcastMessage = {
                  type: "message",
                  messageId: createdMessage._id.toString(),
                  content: data.content,

                  author: {
                    _id: createdMessage.author._id.toString(),
                    username: createdMessage.author.username,
                    profileImageUrl: createdMessage.author.profileImageUrl,
                    userId: createdMessage.author.userId,
                  },
                  replyTo: createdMessage.replyTo,
                  createdAt: new Date(createdMessage.createdAt).getTime(),
                  contentType: createdMessage.contentType,
                };

                fastify.broadcastToChat(chatId, broadcastPayload);
                //const chat = await chatService.getChatById(chatId);
                if (chat) {
                  console.log("Broadcasting new-message notifications");
                  for (const participant of chat.participants) {
                    const userId = participant.user.userId;

                    const unreadCount = await chatService.getUnreadCountForUser(
                      chatId,
                      participant.user._id.toString(),
                    );
                    fastify.broadcastToUser(userId, {
                      type: "new-message",
                      chatId,
                      lastMessage: {
                        content: data.content!,
                        contentType: createdMessage.contentType,
                        author: {
                          _id: createdMessage.author._id.toString(),
                          username: createdMessage.author.username,
                        },
                        createdAt: new Date(createdMessage.createdAt).getTime(),
                      },
                      unreadCount: unreadCount,
                    });
                    console.log("Notification sent to user:", userId);
                  }
                } else {
                  console.log("chat was not found");
                }
                break;
              }

              case "edit": {
                if (!data.messageId || !data.newContent) return;

                const editedMessage: PopulatedMessage =
                  await messageService.editMessage({
                    messageId: data.messageId,
                    newContent: data.newContent,
                    clerkUserId,
                  });

                fastify.broadcastToChat(chatId, {
                  type: "edit",
                  messageId: editedMessage._id.toString(),
                  content: data.newContent,
                  isEdited: true,
                });
                break;
              }

              case "delete": {
                if (!data.messageId) return;

                await messageService.softDeleteMessage({
                  messageId: data.messageId,
                  clerkUserId,
                });

                fastify.broadcastToChat(chatId, {
                  type: "delete",
                  messageId: data.messageId,
                });

                break;
              }

              case "typing": {
                console.log("username: ", user.username);
                // Broadcast that this user is typing
                fastify.broadcastToChat(chatId, {
                  type: "typing",
                  userId: clerkUserId!,
                  username: user.username!, // make sure you have `user` available
                });
                break;
              }
            }
          } else {
            console.log(pendingFile);
            console.log(
              "Received binary data of length:",
              pendingFile?.receivedBytes,
            );
            //put them here
            if (!pendingFile) {
              socket.send(
                JSON.stringify({
                  type: "error",
                  text: "Unexpected binary data",
                }),
              );
              return;
            }
            const chunk = Buffer.isBuffer(raw)
              ? raw
              : Buffer.from(raw as ArrayBuffer);

            pendingFile.chunks.push(chunk);
            pendingFile.receivedBytes += chunk.length;

            // Optional: send progress back to this user only
            const progress = Math.round(
              (pendingFile.receivedBytes / pendingFile.size) * 100,
            );
            console.log("File upload progress:", progress);
            socket.send(JSON.stringify({ type: "file-progress", progress }));

            if (pendingFile.receivedBytes >= pendingFile.size) {
              const fullBuffer = Buffer.concat(pendingFile.chunks);

              // Safety check (in case client sent extra)
              if (fullBuffer.length > pendingFile.size) {
                throw new Error("Received more bytes than declared");
              }
              const { url, public_id } = await uploadToCloudinary(fullBuffer, {
                folder: `chats/${chatId}`,
                public_id: `${Date.now()}-${pendingFile.name.replace(
                  /[^a-z0-9]/gi,
                  "-",
                )}`,
                resource_type: pendingFile.mime.startsWith("image/")
                  ? "image"
                  : pendingFile.mime.startsWith("video/")
                    ? "video"
                    : "raw",
              });

              console.log("File uploaded to:", url);
              const message = await messageService.createMessage({
                content: url,
                chatId,
                clerkUserId,
                contentType: pendingFile.mime.startsWith("image/")
                  ? "image"
                  : pendingFile.mime.startsWith("video/")
                    ? "video"
                    : "file",
                fileName: pendingFile.name,
                mimeType: pendingFile.mime,
                replyToMessageId: pendingFile.replyTo,
                fileSize: pendingFile.receivedBytes,
                cloudinaryPublicId: public_id,
                caption: pendingFile.caption,
              });
              fastify.broadcastToChat(chatId, {
                type: "message",
                messageId: message._id.toString(),
                content: url,
                contentType: message.contentType,
                fileName: pendingFile.name,
                mimeType: pendingFile.mime,
                author: {
                  _id: user._id.toString(),
                  username: user.username!,
                  profileImageUrl: user.profileImageUrl,
                  userId: clerkUserId,
                },
                createdAt: Date.now(),
                replyTo: pendingFile.replyTo,
                caption: message.caption || null,
              });
              socket.send(
                JSON.stringify({
                  type: "file-complete",
                  messageId: message._id.toString(),
                  url,
                }),
              );
              pendingFile = null;
            }
          }
        } catch (err: any) {
          console.error("WS message error:", err);
          socket.send(
            JSON.stringify({
              type: "error",
              text: err.message || "Invalid action",
            }),
          );
        }
      });

      // ── Cleanup on close ──
      socket.on("close", async () => {
        pendingFile = null;

        const clients = chatClients.get(chatId);
        if (clients) {
          clients.delete(socket);
          if (clients.size === 0) chatClients.delete(chatId);
        }

        // ── Presence: check if user is still connected ──
        const stillConnected = [...(clients ?? [])].some(
          (ws: any) => ws.clerkUserId === clerkUserId,
        );

        if (!stillConnected) {
          const presence = fastify.chatPresence.get(chatId);
          if (presence) {
            presence.delete(clerkUserId);

            fastify.broadcastToChat(chatId, {
              type: "presence",
              userId: clerkUserId,
              username,
              status: "offline",
            });

            if (presence.size === 0) {
              fastify.chatPresence.delete(chatId);
            }
          }
        }

        fastify.broadcastToChat(chatId, {
          type: "leave",
          text: `${username} left the chat`,
        });
      });
    },
  );

  // Graceful shutdown
  fastify.addHook("onClose", () => {
    for (const clients of chatClients.values()) {
      for (const client of clients) client.close();
    }
    chatClients.clear();
  });
};

export default websocketChatPlugin;
