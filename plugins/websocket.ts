// src/plugins/websocketChat.ts
import type { FastifyPluginAsync } from "fastify";
import { WebSocket } from "ws";
import { parseMentions } from "../services/mentions.js";
import { getOrCreateUserById } from "../services/user.service.js";
import { clerkWsAuth } from "./ws-auth.js";
import { chatsStore } from "../db/chats.store.js";
import { messagesStore, type MessageView } from "../db/messages.store.js";
import { chatClients, notifyNewMessage } from "../utils/broadcast.js";

import type { BroadcastMessage, PresenceUser } from "./websocket/types.js";
import { SocketUploadManager } from "./websocket/upload.js";
import { FrameRateLimiter, tryAcquireSocket, releaseSocket } from "./websocket/rate-limit.js";
import { checkActionLimit, limitMessage } from "../utils/rate-limit.js";
export type { BroadcastMessage };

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

      // Tag the socket so kick/presence logic can identify its owner
      // without a registry lookup.
      (socket as any).clerkUserId = clerkUserId;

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

      // Owns the binary upload state machine (file-start → chunks →
      // file-complete) for this socket.
      const uploads = new SocketUploadManager({
        fastify,
        socket,
        chatId,
        clerkUserId,
        chat,
      });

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
            ...(msg.forwardedFrom ? { forwardedFrom: msg.forwardedFrom } : {}),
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
              await uploads.handleFileStart(data);
              return;
            }

            switch (data.type) {
              case "message": {
                if (typeof data.content !== "string" || !data.content.trim()) return;

                // Read-only / muted / guest rooms: refuse before persisting.
                // Fresh-state variant: the connection-time `chat` snapshot goes
                // stale when membership/policy/friendship changes mid-session
                // (unfriend lock, kicks, mutes), which previously let removed
                // users keep sending until their next reconnect.
                const deniedReason = await chatsStore.sendMessageDeniedReasonLive(
                  chatId!,
                  clerkUserId!,
                );
                if (deniedReason) {
                  socket.send(JSON.stringify({ type: "error", text: deniedReason }));
                  return;
                }

                // Spec §14: max 30 messages per minute per user (mirrors the
                // REST gate). Shared counter across both paths.
                const msgLimit = await checkActionLimit("message", clerkUserId!);
                if (!msgLimit.allowed) {
                  socket.send(
                    JSON.stringify({ type: "error", text: limitMessage("message") }),
                  );
                  return;
                }

                // Resolve @mentions / @all against the room's members. The
                // raw text is stored as-is; mentions are derived metadata.
                const currentChat = await chatsStore.getChatById(chatId!);
                const participantUsers =
                  (currentChat?.participants ?? []).map((p: any) => ({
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

                await notifyNewMessage(
                  fastify,
                  chat,
                  createdMessage,
                  data.content!,
                  mentions,
                  mentionAll,
                  data.pendingId,
                );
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
            // Binary frame — route into the upload state machine.
            await uploads.handleBinaryChunk(raw);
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
        uploads.abort();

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
