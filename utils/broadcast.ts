// Real-time broadcast helpers shared by chat-room (`chatClients`) and
// chat-list (`broadcastToUser`) sockets. Both fan out over their own client
// registry; only the serialization + send-to-open loop is shared.
import { WebSocket } from "ws";
import type { FastifyInstance } from "fastify";
import type { BroadcastMessage } from "../plugins/websocket.js";
import type { ChatMessageBroadcast } from "../plugins/websocket/types.js";
import { chatListPreview, chatListMediaUrl } from "../plugins/websocket/helpers.js";
import { sendNewMessagePush } from "../services/push.service.js";
import { chatsStore } from "../db/chats.store.js";
import type { ChatView } from "../db/chats.store.js";
import type { MessageView } from "../db/messages.store.js";

export const chatClients = new Map<string, Set<WebSocket>>();

/** Sends `json` to every open socket in `clients`. */
export function sendToOpenClients(clients: Set<WebSocket>, json: string) {
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(json);
    }
  }
}

export function broadcastToChat(chatId: string, payload: BroadcastMessage) {
  const clients = chatClients.get(chatId);
  if (!clients) return;

  sendToOpenClients(clients, JSON.stringify(payload));
}

/**
 * Force-closes every open `/ws/chat` socket [clerkUserId] holds in [chatId].
 * Enforcement backstop for kicks: the client is expected to react to the
 * `kicked` broadcast, but a misbehaving client must lose the write path
 * immediately, not at its next reconnect.
 */
export function closeSocketsFor(chatId: string, clerkUserId: string) {
  const clients = chatClients.get(chatId);
  if (!clients) return;
  for (const ws of clients) {
    if ((ws as any).clerkUserId === clerkUserId) {
      try {
        ws.close(1008, "Removed from chat");
      } catch {
        // Already closing/closed.
      }
    }
  }
}

/**
 * Fans out a system message as a room `message` frame (centered system row on
 * the client). Used by kick/leave/role-change and friend-removal routes so
 * open rooms see the row live and the history replay shares its identity.
 */
export function broadcastSystemMessage(
  app: FastifyInstance,
  chatId: string,
  systemMessage: MessageView,
) {
  app.broadcastToChat(chatId, {
    type: "message",
    messageId: systemMessage._id.toString(),
    content: systemMessage.content,
    author: {
      _id: systemMessage.author?._id?.toString() ?? "",
      username: systemMessage.author?.username ?? "",
      profileImageUrl: systemMessage.author?.profileImageUrl,
      userId: systemMessage.author?.userId ?? "unknown",
    },
    createdAt: new Date(systemMessage.createdAt).getTime(),
    contentType: systemMessage.contentType,
    ...(systemMessage.event ? { event: systemMessage.event } : {}),
  } satisfies BroadcastMessage);
}

/**
 * Fans out a newly created message exactly like the WS text path:
 * 1. `message` frame to the room's open `/ws/chat` sockets,
 * 2. FCM push to the participants (no-op until Firebase is configured),
 * 3. a `new-message` chat-list notification (unread + mentioned counts) to
 *    every participant's `/ws/chat-list` socket.
 *
 * Shared by the WS send/file paths and the REST forward route so the room
 * frame, chat-list previews and push stay identical everywhere.
 */
export async function notifyNewMessage(
  app: FastifyInstance,
  chat: ChatView,
  created: MessageView,
  rawContent: string,
  mentions: { userId: string; username: string }[],
  mentionAll: boolean,
  pendingId?: string,
): Promise<void> {
  const author = created.author;
  const isText = created.contentType === "text" || created.contentType === "system";

  const payload: ChatMessageBroadcast = {
    type: "message",
    messageId: created._id.toString(),
    pendingId,
    content: rawContent,
    contentType: created.contentType,
    author: {
      _id: author?._id?.toString() ?? "",
      username: author?.username ?? "",
      profileImageUrl: author?.profileImageUrl,
      userId: author?.userId ?? "unknown",
    },
    replyTo: created.replyTo?._id ?? null,
    createdAt: new Date(created.createdAt).getTime(),
    ...(isText
      ? {}
      : {
          fileName: created.fileName,
          mimeType: created.mimeType,
          fileSize: created.fileSize,
          caption: created.caption || null,
        }),
    mentions,
    mentionAll,
    ...(created.forwardedFrom ? { forwardedFrom: created.forwardedFrom } : {}),
  };
  broadcastToChat(chat._id, payload);

  const participantClerkIds = chat.participants.map((p) => p.user.userId);
  // Self-muted users (expiry in the future) get no push for this chat.
  // Real-time WS messages still arrive — mute is notifications-only.
  const pushClerkIds = participantClerkIds.filter((id) => {
    const p = chat.participants.find((pp) => pp.user.userId === id);
    if (!p?.selfMutedUntil) return true;
    return Date.parse(p.selfMutedUntil) <= Date.now();
  });
  void sendNewMessagePush(
    {
      chatId: chat._id,
      chatName: chat.name || "Chat",
      senderClerkId: author?.userId ?? "",
      senderName: author?.username ?? "",
      content: chatListPreview(created),
      mentionedClerkIds: mentionAll ? pushClerkIds : mentions.map((m) => m.userId),
    },
    pushClerkIds,
  );

  for (const participant of chat.participants) {
    const userId = participant.user.userId;
    const [unreadCount, mentionedCount] = await Promise.all([
      chatsStore.getUnreadCountForUser(chat._id, userId),
      chatsStore.getUnreadMentionedCountForUser(chat._id, userId),
    ]);
    app.broadcastToUser(userId, {
      type: "new-message",
      chatId: chat._id,
      lastMessage: {
        content: chatListPreview(created),
        contentType: created.contentType,
        mediaUrl: chatListMediaUrl(created),
        author: {
          _id: author?._id?.toString() ?? "",
          username: author?.username ?? "",
        },
        createdAt: new Date(created.createdAt).getTime(),
      },
      unreadCount,
      mentionedCount,
    });
  }
}