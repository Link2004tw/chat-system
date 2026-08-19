// src/plugins/websocketChat.ts
import type { FastifyPluginAsync } from "fastify";
import { WebSocket } from "ws";
import { parseMentions } from "../services/mentions.js";
import { getOrCreateUserById } from "../services/user.service.js";
import { clerkWsAuth } from "./ws-auth.js";
import { uploadToCloudinary } from "../services/cloudinary.service.js";
import { sendNewMessagePush } from "../services/push.service.js";
import { chatsStore } from "../db/chats.store.js";
import { messagesStore, type MessageView } from "../db/messages.store.js";
import { chatClients } from "../utils/broadcast.js";

import type { BroadcastMessage, PresenceUser } from "./websocket/types.js";
import { uploadFailureReason, chatListPreview, chatListMediaUrl } from "./websocket/helpers.js";
import { FrameRateLimiter, tryAcquireSocket, releaseSocket } from "./websocket/rate-limit.js";
export type { BroadcastMessage };

// Server-side cap for files sent over the WebSocket upload path.
// Matches the limit used by the REST upload route; clients should cap lower.
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

declare module "fastify" {
  interface FastifyInstance {
    chatPresence: Map<
      string, // chatId
      Map<string, PresenceUser> // userId → user
    >;
  }
}

const websocketChatPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.decorate(
    "chatPresence",
    new Map<
      string, // chatId
      Map<string, PresenceUser> // userId → user
    >(),
  );

  // ── WebSocket route ──
  fastify.get<{ Querystring: { chatId: string } }>(
    "/ws/chat",
    {
      websocket: true,
      preValidation: [clerkWsAuth(fastify)],
    },
    async (socket: WebSocket, req) => {
      console.log("New WS connection");
      const url = new URL(req.url, `http://${req.headers.host}`);
      const chatId = url.searchParams.get("chatId");

      // Set in preValidation
      const clerkUserId = req.clerkUserId;

      if (!chatId || !clerkUserId) {
        socket.close(1008, "Missing chatId or clerkUserId");
        return;
      }

      // M6: cap concurrent sockets per user (a user flooding connections
      // across many rooms would otherwise grow unbounded state + fan-out).
      if (!tryAcquireSocket(clerkUserId, socket)) {
        socket.close(1008, "Too many connections");
        return;
      }

      // M6: per-socket frame budget for inbound text frames (typing, reads,
      // messages). Binary frames stay bounded by the upload protocol itself.
      const textLimiter = new FrameRateLimiter();

      // ── Handle incoming messages ──
      // Attach the message listener immediately (before the user/chat/history
      // setup below) so frames from eager clients that send on open aren't
      // dropped by `ws` — it only emits 'message' to listeners that already
      // exist. Each message waits for `ready`, resolved once setup completes.
      let pendingFile: {
        name: string;
        size: number;
        mime: string;
        replyTo: string | null;
        chunks: Buffer[];
        receivedBytes: number;
        caption: string | null;
      } | null = null;
      let markReady: () => void = () => {};
      const ready = new Promise<void>((resolve) => {
        markReady = resolve;
      });

      socket.on("message", (raw: any, isBinary: boolean) => {
        void ready.then(() => handleIncoming(raw, isBinary));
      });

      // Get current user
      const user = await getOrCreateUserById(clerkUserId);
      if (!user) {
        socket.close(1008, "User not found");
        return;
      }
      const username = user.username || "Anonymous";

      const chat = (await chatsStore.getChatById(chatId)) as any;
      // Membership gate: direct (DM), protected and private rooms must not
      // leak history, media, presence or chat metadata to non-members.
      // Public rooms stay open (mirrors the REST read path, which lets any
      // authenticated user read/join them). Unknown chatIds are rejected.
      if (
        !chat ||
        (chat.access !== "public" &&
          !chat.participants.some((p: any) => p.user.userId === user.userId))
      ) {
        socket.close(1008, "Access denied to this chat");
        return;
      }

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
      const { messages: history }: { messages: MessageView[] } =
        await messagesStore.getMessages(chatId, 50, undefined, clerkUserId);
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
            replyTo: msg.replyTo ? msg.replyTo._id : null,
            caption: msg.caption || null,
            seenBy: msg.seenBy,
            mentions: msg.mentions,
            mentionAll: msg.mentionAll,
          } satisfies BroadcastMessage),
        );
      }

      // The `system` "Welcome!" below marks history complete for this client;
      // no per-connect "joined the chat" message is broadcast anymore.

      socket.send(JSON.stringify({ type: "system", text: "Welcome!" }));

      markReady(); // setup complete — eager/queued client messages may proceed

      const handleIncoming = async (raw: any, isBinary: boolean) => {
        try {
          if (!isBinary) {
            if (!textLimiter.allow()) {
              socket.close(1008, "Rate limit exceeded");
              return;
            }

            const data = JSON.parse(raw.toString()) as {
              type:
                "message" | "edit" | "delete" | "file-start" | "file-progress" | "typing" | "read";
              content?: string;
              messageId?: string;
              newContent?: string;
              pendingId?: string;
              upToMessageId?: string;
              contentType: "text" | "image" | "file";
              replyTo?: string;
              caption?: string;
              name?: string;
              size?: number;
              mime?: string;
            };

            if (data.type === "file-start") {
              // Only one upload per socket: a client that starts a second
              // upload while one is still buffering would silently orphan the
              // first one (and the old chunks), so reject it explicitly.
              if (pendingFile) {
                socket.send(
                  JSON.stringify({
                    type: "error",
                    text: "Another upload is already in progress",
                  }),
                );
                return;
              }

              // Read-only / muted / guest rooms: refuse before buffering any
              // chunks or touching Cloudinary.
              const deniedReason = chat
                ? chatsStore.sendMessageDeniedReason(chat, clerkUserId)
                : null;
              if (deniedReason) {
                socket.send(JSON.stringify({ type: "error", text: deniedReason }));
                return;
              }

              // Validate
              if (
                typeof data.name !== "string" ||
                typeof data.size !== "number" ||
                data.size <= 0 ||
                typeof data.mime !== "string"
              ) {
                socket.send(JSON.stringify({ type: "error", text: "Bad file metadata" }));
                return;
              }

              if (typeof data.size === "number" && data.size > MAX_FILE_SIZE) {
                socket.send(
                  JSON.stringify({
                    type: "error",
                    text: `File too large (max ${MAX_FILE_SIZE / 1024 / 1024} MB)`,
                  }),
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

              console.log("File upload started:", {
                chatId,
                name: data.name,
                size: data.size,
                mime: data.mime,
              });

              socket.send(JSON.stringify({ type: "file-ack", status: "started" }));
              return;
            }

            switch (data.type) {
              case "message": {
                if (typeof data.content !== "string" || !data.content.trim()) return;

                // Read-only / muted / guest rooms: refuse before persisting.
                const deniedReason = chat
                  ? chatsStore.sendMessageDeniedReason(chat, clerkUserId)
                  : null;
                if (deniedReason) {
                  socket.send(JSON.stringify({ type: "error", text: deniedReason }));
                  return;
                }

                // Resolve @mentions / @all against the room's members. The
                // raw text is stored as-is; mentions are derived metadata.
                const participantUsers =
                  (chat?.participants ?? []).map((p: any) => ({
                    userId: p.user.userId,
                    username: p.user.username,
                  })) ?? [];
                const { mentions, mentionAll } = parseMentions(
                  data.content!,
                  participantUsers,
                  clerkUserId!,
                );

                const createdMessage = (await messagesStore.createMessage({
                  content: data.content!,
                  chatId: chatId!,
                  clerkUserId: clerkUserId!, // Use the authenticated user's ID
                  contentType: data.contentType!,
                  replyToMessageId: data.replyTo || null,
                  mentions,
                  mentionAll,
                })) as any;
                console.log(createdMessage);

                const broadcastPayload: BroadcastMessage = {
                  type: "message",
                  messageId: createdMessage._id.toString(),
                  pendingId: data.pendingId,
                  content: data.content,
                  mentions: createdMessage.mentions ?? [],
                  mentionAll: createdMessage.mentionAll ?? false,

                  author: {
                    _id: createdMessage.author._id.toString(),
                    username: createdMessage.author.username,
                    profileImageUrl: createdMessage.author.profileImageUrl,
                    userId: createdMessage.author.userId ?? "unknown",
                  },
                  replyTo: createdMessage.replyTo?._id ?? null,
                  createdAt: new Date(createdMessage.createdAt).getTime(),
                  contentType: createdMessage.contentType,
                };

                fastify.broadcastToChat(chatId, broadcastPayload);

                // FCM push to the other participants (no-op until Firebase
                // is configured). Mentioned users get a `mention` flag so the
                // notification can say "mentioned you".
                const participantClerkIds = chat?.participants.map((p: any) => p.user.userId) ?? [];
                void sendNewMessagePush(
                  {
                    chatId,
                    chatName: chat?.name || "Chat",
                    senderClerkId: clerkUserId!,
                    senderName: createdMessage.author.username,
                    content: data.content!,
                    mentionedClerkIds: mentionAll
                      ? participantClerkIds
                      : mentions.map((m) => m.userId),
                  },
                  participantClerkIds,
                );

                if (chat) {
                  console.log("Broadcasting new-message notifications");
                  for (const participant of chat.participants) {
                    const userId = participant.user.userId;

                    const [unreadCount, mentionedCount] = await Promise.all([
                      chatsStore.getUnreadCountForUser(chatId, participant.user.userId),
                      chatsStore.getUnreadMentionedCountForUser(chatId, participant.user.userId),
                    ]);
                    fastify.broadcastToUser(userId, {
                      type: "new-message",
                      chatId,
                      lastMessage: {
                        content: chatListPreview(createdMessage),
                        contentType: createdMessage.contentType,
                        mediaUrl: chatListMediaUrl(createdMessage),
                        author: {
                          _id: createdMessage.author._id.toString(),
                          username: createdMessage.author.username,
                        },
                        createdAt: new Date(createdMessage.createdAt).getTime(),
                      },
                      unreadCount: unreadCount,
                      mentionedCount,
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

                // Only messages in THIS room may be edited (mirrors `read`).
                const editTarget = await messagesStore.getMessageById(data.messageId);
                if (!editTarget || editTarget.chat !== chatId) return;

                // Re-resolve mentions against the room's current members
                // (the edited text may mention different people).
                const participantUsers =
                  (chat?.participants ?? []).map((p: any) => ({
                    userId: p.user.userId,
                    username: p.user.username,
                  })) ?? [];
                const { mentions, mentionAll } = parseMentions(
                  data.newContent!,
                  participantUsers,
                  clerkUserId!,
                );

                const editedMessage = (await messagesStore.editMessage({
                  messageId: data.messageId,
                  newContent: data.newContent,
                  clerkUserId,
                  mentions,
                  mentionAll,
                })) as any;

                fastify.broadcastToChat(chatId, {
                  type: "edit",
                  messageId: editedMessage._id.toString(),
                  content: data.newContent,
                  mentions: editedMessage.mentions ?? [],
                  mentionAll: editedMessage.mentionAll ?? false,
                  isEdited: true,
                });
                break;
              }

              case "delete": {
                if (!data.messageId) return;

                // Only messages in THIS room may be deleted (mirrors `read`).
                const deleteTarget = await messagesStore.getMessageById(data.messageId);
                if (!deleteTarget || deleteTarget.chat !== chatId) return;

                await messagesStore.softDeleteMessage({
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

              case "read": {
                // Read receipt: the reader acks the newest visible message.
                // Resolve it to a timestamp, move the member cursor forward
                // (forward-only), tell the room who read up to where, and
                // refresh the reader's own chat-list unread badge.
                if (typeof data.upToMessageId !== "string" || !data.upToMessageId) return;
                const readMsg = await messagesStore.getMessageById(data.upToMessageId);
                if (!readMsg || readMsg.chat !== chatId) return;
                const readRes = await chatsStore.advanceReadCursor(
                  chatId,
                  clerkUserId!,
                  readMsg._id,
                  readMsg.createdAt,
                );
                if (!readRes.updated) break;
                fastify.broadcastToChat(chatId, {
                  type: "read",
                  chatId,
                  userId: clerkUserId!,
                  username: user.username,
                  lastReadMessage: readRes.lastReadMessage,
                  lastReadAt: readRes.lastReadAt,
                } satisfies BroadcastMessage);
                const [unreadCount, mentionedCount] = await Promise.all([
                  chatsStore.getUnreadCountForUser(chatId, clerkUserId!),
                  chatsStore.getUnreadMentionedCountForUser(chatId, clerkUserId!),
                ]);
                fastify.broadcastToUser(clerkUserId!, {
                  type: "unread-update",
                  chatId,
                  unreadCount,
                  mentionedCount,
                });
                break;
              }
            }
          } else {
            if (!pendingFile) {
              socket.send(
                JSON.stringify({
                  type: "error",
                  text: "Unexpected binary data",
                }),
              );
              return;
            }
            const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);

            // Refuse to buffer more bytes than the client declared in file-start
            if (pendingFile.receivedBytes + chunk.length > pendingFile.size) {
              pendingFile = null;
              socket.send(
                JSON.stringify({
                  type: "error",
                  text: "Received more bytes than declared",
                }),
              );
              return;
            }

            pendingFile.chunks.push(chunk);
            pendingFile.receivedBytes += chunk.length;

            // Optional: send progress back to this user only
            const progress = Math.round((pendingFile.receivedBytes / pendingFile.size) * 100);
            console.log("File upload progress:", progress);
            socket.send(JSON.stringify({ type: "file-progress", progress }));

            if (pendingFile.receivedBytes >= pendingFile.size) {
              const fileName = pendingFile.name;
              const size = pendingFile.size;
              const mime = pendingFile.mime;
              try {
                const fullBuffer = Buffer.concat(pendingFile.chunks);

                // Safety check (in case client sent extra)
                if (fullBuffer.length > pendingFile.size) {
                  throw new Error("Received more bytes than declared");
                }
                const { url, public_id } = await uploadToCloudinary(fullBuffer, {
                  folder: `chats/${chatId}`,
                  public_id: `${Date.now()}-${pendingFile.name.replace(/[^a-z0-9]/gi, "-")}`,
                  resource_type: pendingFile.mime.startsWith("image/")
                    ? "image"
                    : pendingFile.mime.startsWith("audio/")
                      ? "video" // audio uploads use resource_type video for streamable playback
                      : pendingFile.mime.startsWith("video/")
                        ? "video"
                        : "raw",
                });

                console.log("File uploaded:", { chatId, url, public_id });
                const message = await messagesStore.createMessage({
                  content: url,
                  chatId,
                  clerkUserId,
                  contentType: pendingFile.mime.startsWith("image/")
                    ? "image"
                    : pendingFile.mime.startsWith("audio/")
                      ? "audio"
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

                // FCM push for media messages (no-op until Firebase is
                // configured).
                void sendNewMessagePush(
                  {
                    chatId,
                    chatName: chat?.name || "Chat",
                    senderClerkId: clerkUserId,
                    senderName: user.username!,
                    content: chatListPreview(message),
                  },
                  chat?.participants.map((p: any) => p.user.userId) ?? [],
                );

                // Chat-list notification so every participant's list updates
                // live (mirrors the text-message path; the media path was
                // missing it, so image/file previews only appeared on refetch).
                for (const participant of chat?.participants ?? []) {
                  const unreadCount = await chatsStore.getUnreadCountForUser(
                    chatId,
                    participant.user.userId,
                  );
                  fastify.broadcastToUser(participant.user.userId, {
                    type: "new-message",
                    chatId,
                    lastMessage: {
                      content: chatListPreview(message),
                      contentType: message.contentType,
                      mediaUrl: chatListMediaUrl(message),
                      author: {
                        _id: user._id.toString(),
                        username: user.username!,
                      },
                      createdAt: new Date(message.createdAt).getTime(),
                    },
                    unreadCount,
                  });
                }
              } catch (err: any) {
                pendingFile = null;
                console.error("File upload failed:", { chatId, fileName, size, mime }, err);
                socket.send(
                  JSON.stringify({
                    type: "error",
                    text: `Upload failed: ${uploadFailureReason(
                      err,
                      "the upload could not be completed",
                    )}`,
                  }),
                );
              }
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
      };

      // ── Cleanup on close ──
      socket.on("close", async () => {
        pendingFile = null;

        releaseSocket(clerkUserId, socket);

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
