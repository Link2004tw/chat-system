import type { FastifyInstance } from "fastify";
import { getOrCreateUserById } from "../../services/user.service.js";
import { chatsStore } from "../../db/chats.store.js";
import {
  messagesStore,
  InvalidDeltaCursorError,
  type MessageView,
} from "../../db/messages.store.js";
import { notifyNewMessage } from "../../utils/broadcast.js";
import { checkActionLimit, limitMessage } from "../../utils/rate-limit.js";

interface SendMessageBody {
  content: string;
}

interface EditMessageBody {
  content: string;
}

export default async function messagesRoutes(app: FastifyInstance) {
  const getCurrentUserId = async (request: any) => {
    const userId = request.auth.userId;
    if (!userId) throw app.httpErrors.unauthorized("Authentication required");
    return userId;
  };

  app.get<{
    Params: { chatId: string };
    Querystring: { limit?: string; before?: string; after?: string };
  }>("/", async (request) => {
    // 1. Get authenticated Clerk user ID
    const clerkUserId = await getCurrentUserId(request);

    // 2. Extract params and query
    const { chatId } = request.params;

    const rawLimit = request.query.limit;
    const limit = rawLimit ? parseInt(rawLimit) : 50;

    if (isNaN(limit) || limit < 1 || limit > 100) {
      throw app.httpErrors.badRequest("Limit must be a number between 1 and 100");
    }

    const before = request.query.before;
    const after = request.query.after;

    if (before !== undefined && after !== undefined) {
      throw app.httpErrors.badRequest("Use either 'before' or 'after', not both");
    }

    // 3. Verify user is a participant
    const user = await getOrCreateUserById(clerkUserId);

    const chat = await chatsStore.getChatById(chatId);
    if (!chat) {
      throw app.httpErrors.notFound("Chat not found");
    }

    // Check if user is already a participant
    const participantExists = chat.participants.some((p) => p.user.userId === user.userId);

    if (!participantExists) {
      if (chat.access !== "public") {
        throw app.httpErrors.forbidden("You are not a member of this chat");
      }
      // Add user as a member if not already in chat
      await chatsStore.addMember(chatId, user.userId, "member");
    }

    const roomName = await chatsStore.getRoomName(chatId, clerkUserId);

    // 4. Fetch messages: `after` = delta catch-up (strictly newer than the
    //    cursor, oldest-first — local-first sync); otherwise the classic
    //    newest-first page with backward `before` pagination.
    let page: {
      messages: MessageView[];
      hasMore: boolean;
      nextCursor?: string | null;
      nextAfter?: string | null;
    };
    if (after !== undefined) {
      try {
        page = await messagesStore.getMessagesAfter(chatId, limit, after, clerkUserId);
      } catch (err) {
        if (err instanceof InvalidDeltaCursorError) {
          throw app.httpErrors.badRequest(err.message);
        }
        throw err;
      }
    } else {
      page = await messagesStore.getMessages(chatId, limit, before, clerkUserId);
    }
    const { messages, hasMore } = page;

    // 5. Return messages in chronological order
    return {
      messages,
      name: roomName,
      more: hasMore,
      ...(after !== undefined
        ? { nextAfter: page.nextAfter ?? null }
        : { nextCursor: page.nextCursor }),
      canSendMessages: chat.canSendMessages,
      isDm: chat.access === "direct",
    };
  });

  app.post<{ Params: { chatId: string }; Body: SendMessageBody }>("/", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    const { chatId } = request.params;
    const { content } = request.body;

    // Enforce room send policy (read-only / guests / muted / DM friendship)
    // on the REST path too — the same fresh-state gate as the WS path.
    const deniedReason = await chatsStore.sendMessageDeniedReasonLive(chatId, clerkUserId);
    if (deniedReason) {
      throw app.httpErrors.forbidden(deniedReason);
    }

    // Spec §14: max 30 messages per minute per user (mirrors the WS gate).
    const msgLimit = await checkActionLimit("message", clerkUserId);
    if (!msgLimit.allowed) {
      reply.header("Retry-After", msgLimit.retryAfterSeconds);
      throw app.httpErrors.tooManyRequests(limitMessage("message"));
    }

    const message = await messagesStore.createMessage({
      content,
      chatId,
      clerkUserId,
    });

    return reply.status(201).send(message);
  });

  app.patch<{
    Params: { chatId: string; messageId: string };
    Body: EditMessageBody;
  }>("/:messageId", async (request) => {
    const clerkUserId = await getCurrentUserId(request);
    const { messageId } = request.params;
    const { content } = request.body;

    const updatedMessage = await messagesStore.editMessage({
      messageId,
      newContent: content,
      clerkUserId,
    });

    return updatedMessage;
  });
  app.delete<{ Params: { chatId: string; messageId: string } }>(
    "/:messageId",
    async (request, reply) => {
      const clerkUserId = await getCurrentUserId(request);
      const { messageId } = request.params;

      const result = await messagesStore.deleteMessage({
        messageId,
        clerkUserId,
      });

      return reply.status(200).send(result);
    },
  );

  app.post<{ Params: { chatId: string; messageId: string } }>(
    "/:messageId/delete-for-me",
    async (request, reply) => {
      const clerkUserId = await getCurrentUserId(request);
      const { messageId } = request.params;

      const result = await messagesStore.markDeletedForUser({
        messageId,
        clerkUserId,
      });

      return reply.status(200).send(result);
    },
  );

  // POST /chats/:chatId/messages/:messageId/forward — copy a message from
  // this chat into [targetChatId] as a NEW message authored by the caller
  // (tagged `forwardedFrom`). Enforces source + target membership and the
  // target chat's send policy; broadcasts to the target exactly like a WS
  // send (room frame + chat-list `new-message` + push).
  app.post<{
    Params: { chatId: string; messageId: string };
    Body: { targetChatId?: string };
  }>("/:messageId/forward", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    const { chatId, messageId } = request.params;
    const targetChatId = request.body?.targetChatId;

    if (typeof targetChatId !== "string" || !targetChatId.trim()) {
      throw app.httpErrors.badRequest("targetChatId is required");
    }

    const message = await messagesStore.forwardMessage({
      messageId,
      sourceChatId: chatId,
      targetChatId: targetChatId.trim(),
      clerkUserId,
    });

    const target = await chatsStore.getChatById(targetChatId.trim());
    if (target) {
      await notifyNewMessage(
        app,
        target,
        message,
        message.content,
        message.mentions ?? [],
        message.mentionAll ?? false,
      );
    }

    return reply.status(201).send(message);
  });
}
