import type { FastifyInstance } from "fastify";
import { getOrCreateUserById } from "../../services/user.service.js";
import { chatsStore } from "../../db/chats.store.js";

interface SendMessageBody {
  content: string;
}

interface EditMessageBody {
  content: string;
}

export default async function messagesRoutes(app: FastifyInstance) {
  const getCurrentUserId = async (request: any) => {
    //console.log("in get currUser", request.auth);
    const userId = request.auth.userId;
    //console.log(userId);
    if (!userId) throw app.httpErrors.unauthorized("Authentication required");
    return userId;
  };

  app.get<{
    Params: { chatId: string };
    Querystring: { limit?: string; before?: string };
  }>("/", async (request) => {
    // 1. Get authenticated Clerk user ID
    const clerkUserId = await getCurrentUserId(request);

    // 2. Extract params and query
    const { chatId } = request.params;

    const rawLimit = request.query.limit;
    const limit = rawLimit ? parseInt(rawLimit) : 50;

    if (isNaN(limit) || limit < 1 || limit > 100) {
      throw app.httpErrors.badRequest(
        "Limit must be a number between 1 and 100",
      );
    }

    const before = request.query.before;

    // 3. Verify user is a participant
    const user = await getOrCreateUserById(clerkUserId);

    const chat = await chatsStore.getChatById(chatId);
    if (!chat) {
      throw app.httpErrors.notFound("Chat not found");
    }

    // Check if user is already a participant
    const participantExists = chat.participants.some(
      (p) => p.user.userId === user.userId,
    );

    if (!participantExists) {
      if (chat.access !== "public") {
        throw app.httpErrors.forbidden("You are not a member of this chat");
      }
      // Add user as a member if not already in chat
      await request.server.chatService.joinChat(chatId, user.userId);
    }

    const roomName = await request.server.chatService.getRoomName(
      chatId,
      clerkUserId,
    );

    // 4. Fetch messages using your MessageService (hiding messages the
    //    caller deleted for themselves).
    const { messages, hasMore, nextCursor } =
      await request.server.messageService.getMessages(
        chatId,
        limit,
        before,
        clerkUserId,
      );

    // 5. Return messages in chronological order
    return {
      messages,
      name: roomName,
      more: hasMore,
      nextCursor,
      canSendMessages: chat.canSendMessages,
      isDm: chat.access === "direct",
    };
  });

  app.post<{ Params: { chatId: string }; Body: SendMessageBody }>(
    "/",
    async (request, reply) => {
      const clerkUserId = await getCurrentUserId(request);
      const { chatId } = request.params;
      const { content } = request.body;

      const message = await request.server.messageService.createMessage({
        content,
        chatId,
        clerkUserId,
      });

      // Optional: Broadcast via WebSocket here if you want REST to trigger real-time
      // request.server.websocketServer?.publish('chat:' + chatId, { type: 'new_message', message });

      return reply.status(201).send(message);
    },
  );

  app.patch<{
    Params: { chatId: string; messageId: string };
    Body: EditMessageBody;
  }>("/:messageId", async (request) => {
    const clerkUserId = await getCurrentUserId(request);
    const { messageId } = request.params;
    const { content } = request.body;

    const updatedMessage = await request.server.messageService.editMessage({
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

      const result = await request.server.messageService.deleteMessage({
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

      const result = await request.server.messageService.markDeletedForUser({
        messageId,
        clerkUserId,
      });

      return reply.status(200).send(result);
    },
  );
}
