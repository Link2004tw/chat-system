import type { FastifyInstance } from "fastify";
import { getOrCreateUserById } from "../../services/user.service.js";
import { MessageService } from "../../services/message.service.js";
import { DictionaryService } from "../../services/dictionary.service.js";
import { usersStore } from "../../db/users.store.js";
import messagesRoutes from "../messages/messages.route.js";
import { requestsStore } from "../../db/requests.store.js";

const dictionaryService = new DictionaryService();

interface UpdateNameBody {
  name: string;
}

interface UpdateAccessBody {
  access: "direct" | "private" | "public" | "protected";
  inviteCode?: string;
}

interface UpdateCanSendMessageBody {
  canSendMessages: "everyone" | "admins";
}

export default async function chatIdRoutes(app: FastifyInstance) {
  const getCurrentUserId = async (request: any) => {
    const userId = request.auth.userId;
    if (!userId) throw app.httpErrors.unauthorized("Authentication required");
    return userId;
  };

  const validateChatAndAdmin = async (request: any) => {
    const clerkUserId = await getCurrentUserId(request);
    const currentUser = await getOrCreateUserById(clerkUserId);
    const { chatId } = request.params;

    const chat = await request.server.chatService.getChatById(chatId);
    if (!chat) {
      throw app.httpErrors.notFound("Chat not found");
    }

    if (chat.access === "direct") {
      throw app.httpErrors.badRequest("Cannot update direct message chats");
    }

    const isAdmin = request.server.chatService.isAdmin(chat, currentUser._id);
    if (!isAdmin) {
      throw app.httpErrors.forbidden("Only admins can update room info");
    }

    return { chat, currentUser, chatId, clerkUserId };
  };

  const broadcastRoomUpdate = async (
    app: FastifyInstance,
    chatId: string,
    updates: Record<string, unknown>,
    currentUser: any,
  ) => {
    const chat = await request_server_getChat(app, chatId);

    for (const participant of chat!.participants) {
      app.broadcastToUser(participant.user.userId.toString(), {
        type: "room-update",
        chatId,
        updates,
      });
    }

    const messageService = new MessageService();
    await messageService.createMessage({
      clerkUserId: currentUser.userId,
      chatId,
      content: `${currentUser.username} updated the room`,
      contentType: "system",
      event: "room-update",
    });

    app.broadcastToChat(chatId, {
      type: "room-update",
      text: `${currentUser.username} updated the room`,
      ...(updates.name !== undefined ? { name: String(updates.name) } : {}),
      createdAt: Date.now(),
    });
  };

  // Small helper: fetch a chat view for broadcasting (keeps broadcastRoomUpdate's
  // signature readable).
  async function request_server_getChat(
    app: FastifyInstance,
    chatId: string,
  ) {
    return app.chatService.getChatById(chatId);
  }

  app.put<{ Params: { chatId: string }; Body: UpdateNameBody }>(
    "/name",
    async (request, reply) => {
      const { currentUser, chatId } = await validateChatAndAdmin(request);
      const { name } = request.body;

      const updatedChat = await request.server.chatService.setChatName(
        chatId,
        name,
      );

      await broadcastRoomUpdate(app, chatId, { name }, currentUser);

      return reply.send({ success: true, chat: updatedChat });
    },
  );

  app.put<{ Params: { chatId: string }; Body: UpdateAccessBody }>(
    "/access",
    async (request, reply) => {
      const { currentUser, chatId } = await validateChatAndAdmin(request);
      const { access, inviteCode } = request.body;

      if (access === "direct") {
        throw app.httpErrors.badRequest("Cannot set direct access");
      }

      const updatedChat = await request.server.chatService.setChatAccess(
        chatId,
        access,
        inviteCode,
      );

      await broadcastRoomUpdate(
        app,
        chatId,
        { access, inviteCode: inviteCode || "" },
        currentUser,
      );

      return reply.send({ success: true, chat: updatedChat });
    },
  );

  app.put<{ Params: { chatId: string }; Body: UpdateCanSendMessageBody }>(
    "/canSendMessage",
    async (request, reply) => {
      const { currentUser, chatId } = await validateChatAndAdmin(request);
      const { canSendMessages } = request.body;

      const updatedChat = await request.server.chatService.setChatSendPolicy(
        chatId,
        canSendMessages,
      );

      await broadcastRoomUpdate(
        app,
        chatId,
        { canSendMessages },
        currentUser,
      );

      return reply.send({ success: true, chat: updatedChat });
    },
  );

  app.get<{ Params: { chatId: string } }>("/info", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    if (!clerkUserId) {
      throw app.httpErrors.unauthorized("Authentication required");
    }
    const { chatId } = request.params;
    const chat = await request.server.chatService.getChatById(chatId);
    if (!chat) {
      return reply.code(404).send({ message: "Chat not found" });
    }
    const chatInfo: any = { ...chat };
    const me = await usersStore.getUserByClerkId(clerkUserId);
    if (!me) {
      return reply.code(404).send({ message: "User not found" });
    }
    if (request.server.chatService.isAdmin(chat, me._id)) {
      chatInfo.requests = await requestsStore.getJoinRequests(chatId);
    }
    return reply.status(200).send({
      ...chatInfo,
      myRelation: chatInfo?.participants.find(
        (p: any) => p.user.userId === clerkUserId,
      )?.role,
    });
  });

  app.get<{ Params: { chatId: string } }>("/media", async (request) => {
    const { chatId } = request.params;
    const mediaMessages =
      await request.server.messageService.getMediaMessages(chatId);
    return mediaMessages;
  });

  app.post<{ Params: { chatId: string } }>("/join", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    const user = await getOrCreateUserById(clerkUserId);
    const { chatId } = request.params;

    const chat = await request.server.chatService.getChatById(chatId);
    if (!chat) {
      throw app.httpErrors.notFound("Chat not found");
    }

    // Only public rooms can be joined freely
    if (chat.access !== "public") {
      throw app.httpErrors.forbidden("You cannot join this chat directly");
    }

    // Check if already a participant
    const participantExists = chat.participants.some(
      (p) => p.user.userId === user.userId,
    );

    if (participantExists) {
      return reply.status(200).send({ message: "Already a member" });
    }

    await request.server.chatService.joinChat(chatId, user.userId);

    return reply.status(201).send({
      message: "Joined chat successfully",
      chatId: chat._id.toString(),
    });
  });

  app.post<{ Params: { chatId: string }; Body: { username: string } }>(
    "/invite",
    {
      schema: {
        params: {
          type: "object",
          required: ["chatId"],
          properties: {
            chatId: { type: "string" },
          },
        },
        body: {
          type: "object",
          required: ["username"],
          properties: {
            username: { type: "string" },
          },
        },
      },
    },
    async (request, reply) => {
      const clerkUserId = await getCurrentUserId(request);
      const { chatId } = request.params;
      const { username } = request.body;
      const currentUser = await getOrCreateUserById(clerkUserId);
      if (!currentUser) {
        return reply.code(404).send({ message: "User not found" });
      }
      const chat = await request.server.chatService.getChatById(chatId);
      if (!chat) {
        return reply.code(404).send({ message: "Chat not found" });
      }
      if (chat.access === "direct") {
        return reply
          .code(400)
          .send({ message: "Cannot invite users to direct chats" });
      }
      const requester = chat.participants.find(
        (p) => p.user.userId === currentUser.userId,
      );

      if (!requester || !["owner", "admin"].includes(requester.role)) {
        return reply.code(403).send({ message: "Not allowed" });
      }
      const userToInvite = await usersStore.getUserByUsername(username.trim());

      if (!userToInvite) {
        return reply.code(404).send({ message: "User not found" });
      }

      const exists = chat.participants.some(
        (p) => p.user.userId === userToInvite.userId,
      );

      if (exists) {
        return reply.code(400).send({ message: "User already in chat" });
      }
      await request.server.chatService.joinChat(chatId, userToInvite.userId);

      const messageServce = new MessageService();
      const systemMessage = await messageServce.createMessage({
        clerkUserId: clerkUserId,
        chatId,
        content: `${userToInvite ? userToInvite.username : "Unknown user"} was invited to the room by ${currentUser.username}`,
        contentType: "system",
        event: "invite",
      });
      app.broadcastToUser(userToInvite.userId, {
        type: "invited",
        chatId,
        systemMessage: systemMessage
          ? {
              content: `You were invited to the room by ${currentUser.username}`,
              contentType: "system",
              createdAt: new Date(systemMessage.createdAt).getTime(),
            }
          : undefined,
      });
      const updatedChat = await request.server.chatService.getChatById(chatId);

      for (const participant of updatedChat!.participants) {
        app.broadcastToUser(participant.user.userId.toString(), {
          type: "invited",
          chatId,
          systemMessage: systemMessage
            ? {
                content: `${userToInvite ? userToInvite.username : "Unknown user"} was invited to the room by ${currentUser.username}`,
                contentType: "system",
                createdAt: new Date(systemMessage.createdAt).getTime(),
              }
            : undefined,
        });
      }
      app.broadcastToChat(chatId, {
        type: "invited",
        text: `${userToInvite ? userToInvite.username : "Unknown user"} was invited to the room by ${currentUser.username}`,
        createdAt: Date.now(),
      });

      return reply.send({ success: true });
    },
  );

  app.delete<{ Params: { chatId: string } }>(
    "/leave",
    async (request, reply) => {
      const clerkUserId = await getCurrentUserId(request);
      const user = await getOrCreateUserById(clerkUserId);
      const { chatId } = request.params;
      const chat = await request.server.chatService.getChatById(chatId);
      if (!chat) {
        return reply.code(404).send({ message: "Chat not found" });
      }

      const leavingParticipant = chat.participants.find(
        (p) => p.user.userId === user.userId,
      );
      if (!leavingParticipant) {
        return reply
          .code(400)
          .send({ message: "You are not a member of this chat" });
      }
      const wasOwner = leavingParticipant.role === "owner";
      const remaining = chat.participants.filter(
        (p) => p.user.userId !== user.userId,
      );

      await request.server.chatService.leaveChat(chatId, user.userId);

      if (wasOwner) {
        if (remaining.length === 0) {
          // Room empty → delete room
          await request.server.chatService.destroyChat(chatId);
          return reply.send({ success: true, message: "Room deleted" });
        } else {
          // Transfer ownership to first admin/member
          await request.server.chatService.promoteMember(
            chatId,
            remaining[0]!.user.userId,
          );
        }
      }

      // The leaving user's chat list removes the chat (the "X left the
      // chat" system message is no longer persisted or broadcast).
      app.broadcastToUser(clerkUserId, {
        type: "leave-chat",
        chatId,
      });
      return reply.send({ success: true });
    },
  );

  // POST /chats/:chatId/join-request
  app.post<{
    Params: { chatId: string };
  }>("/join-request", async (request, reply) => {
    try {
      const clerkUserId = await getCurrentUserId(request);
      const user = await getOrCreateUserById(clerkUserId);

      if (!user) {
        throw app.httpErrors.unauthorized("User not found");
      }

      const { chatId } = request.params;

      const chat = await request.server.chatService.getChatById(chatId);

      if (!chat) {
        throw app.httpErrors.notFound("Chat not found");
      }

      if (chat.access !== "protected") {
        throw app.httpErrors.badRequest(
          "Join requests are only allowed for protected rooms",
        );
      }

      const isParticipant = chat.participants.some(
        (p) => p.user.userId === user.userId,
      );

      if (isParticipant) {
        throw app.httpErrors.conflict("You are already a member of this chat");
      }

      // Create join request (throws RequestError when one is already pending)
      const joinRequest = await requestsStore.createJoinRequest(chatId, clerkUserId);

      // 7️⃣ Notify admins (WS)
      for (const participant of chat.participants) {
        if (participant.role === "admin" || participant.role === "owner") {
          app.broadcastToUser(participant.user.userId, {
            type: "join-request",
            chatId: chat._id.toString(),
            user: {
              userId: user.userId,
              username: user.username,
            },
          });
        }
      }

      return reply.code(201).send({
        status: joinRequest.status,
        requestId: joinRequest.requestId,
      });
    } catch (err) {
      request.log.error(err, "Failed to create join request");
      throw err;
    }
  });

  // GET /chats/:chatId/requests
  app.get<{
    Params: { chatId: string };
  }>("/requests", async (request) => {
    try {
      // 1️⃣ Auth
      const clerkUserId = await getCurrentUserId(request);
      const currentUser = await getOrCreateUserById(clerkUserId);

      if (!currentUser) {
        throw app.httpErrors.unauthorized("User not found");
      }

      const { chatId } = request.params;

      // 2️⃣ Fetch chat
      const chat = await request.server.chatService.getChatById(chatId);

      if (!chat) {
        throw app.httpErrors.notFound("Chat not found");
      }

      // 3️⃣ Ensure protected
      if (chat.access !== "protected") {
        throw app.httpErrors.badRequest(
          "Join requests are only available for protected chats",
        );
      }

      // 4️⃣ Check admin / owner
      const me = chat.participants.find(
        (p) => p.user.userId === currentUser.userId,
      );

      if (!me || !["admin", "owner"].includes(me.role)) {
        throw app.httpErrors.forbidden("Only admins can view join requests");
      }

      // 5️⃣ Fetch pending requests (oldest first)
      return requestsStore.getJoinRequests(chatId);
    } catch (err) {
      request.log.error(err, "Failed to load join requests");
      throw err;
    }
  });

  app.put<{
    Params: { chatId: string; requestId: string };
    Body: { action: "accept" | "reject" };
  }>("/requests/:requestId", async (request, reply) => {
    try {
      const clerkUserId = await getCurrentUserId(request);
      const currentUser = await getOrCreateUserById(clerkUserId);
      if (!currentUser) {
        throw app.httpErrors.unauthorized("User not found");
      }
      const { chatId, requestId } = request.params;
      const { action } = request.body;
      app.log.info(
        `Processing join request ${requestId} for chat ${chatId} with action ${action} by user ${currentUser.username}`,
      );
      const chat = await request.server.chatService.getChatById(chatId);
      if (!chat) {
        throw app.httpErrors.notFound("Chat not found");
      }
      const me = chat.participants.find(
        (p) => p.user.userId === currentUser.userId,
      );
      if (!me || !["admin", "owner"].includes(me.role)) {
        throw app.httpErrors.forbidden("Only admins can manage join requests");
      }

      const requesterId = await requestsStore.getJoinRequestUser(requestId);
      await requestsStore.respondToJoinRequest({
        chatId,
        requestId,
        action,
        clerkUserId,
      });

      if (requesterId) {
        app.broadcastToUser(requesterId, {
          type: "join-request-updated",
          chatId: chat._id.toString(),
          status: action === "accept" ? "accepted" : "rejected",
        });
      }
      return reply.send({ success: true });
    } catch (err) {
      request.log.error(err, "Failed to process join request");
      throw err;
    }
  });

  app.post<{ Params: { chatId: string }; Body: { targettedUserId: string } }>(
    "/kick",
    async (request, reply) => {
      const clerkUserId = await getCurrentUserId(request);
      const currentUser = await getOrCreateUserById(clerkUserId);
      if (!currentUser) {
        return reply.code(404).send({ message: "User not found" });
      }
      const { chatId } = request.params;
      const { targettedUserId } = request.body;
      const chat = await request.server.chatService.getChatById(chatId);
      if (!chat) {
        return reply.code(404).send({ message: "Chat not found" });
      }

      const isAdmin = request.server.chatService.isAdmin(
        chat,
        currentUser.userId,
      );
      if (!isAdmin) {
        return reply.code(403).send({ message: "Not allowed" });
      }
      const targetParticipant = chat.participants.find(
        (p) => p.user.userId === targettedUserId,
      );

      if (!targetParticipant) {
        return reply.code(404).send({ message: "Target user not in chat" });
      }

      // Prevent kicking the owner
      if (targetParticipant.role === "owner") {
        return reply.code(403).send({ message: "Cannot kick the owner" });
      }

      await request.server.chatService.leaveChat(chatId, targettedUserId);

      const messageServce = new MessageService();
      const targetUser = await usersStore.getUserByClerkId(targettedUserId);

      const systemMessage = await messageServce.createMessage({
        clerkUserId: clerkUserId,
        chatId,
        content: `${targetUser ? targetUser.username : "Unknown user"} was kicked from the room by ${currentUser.username}`,
        contentType: "system",
        event: "kick",
      });

      const kickPayload = {
        type: "kicked",
        chatId,
        systemMessage: systemMessage
          ? {
              content: `You were kicked from the room by ${currentUser.username}`,
              contentType: "system",
              author: {
                _id: currentUser._id.toString(),
                username: currentUser.username,
              },
              createdAt: new Date(systemMessage.createdAt).getTime(),
            }
          : undefined,
      } as any;
      app.broadcastToUser(targettedUserId, kickPayload);

      const updatedChat = await request.server.chatService.getChatById(chatId);
      for (const participant of updatedChat!.participants) {
        const kickBroadcastPayload = {
          type: "kicked",
          chatId,
          systemMessage: systemMessage
            ? {
                content: `${targetUser ? targetUser.username : "Unknown user"} was kicked from the room by ${currentUser.username}`,
                contentType: "system",
                author: {
                  _id: currentUser._id.toString(),
                  username: currentUser.username,
                },
                createdAt: new Date(systemMessage.createdAt).getTime(),
              }
            : undefined,
        } as any;
        app.broadcastToUser(
          participant.user.userId.toString(),
          kickBroadcastPayload,
        );
      }

      app.broadcastToChat(chatId, {
        type: "kick",
        text: `${targetUser?.username || "Unknown user"} was removed from the room by ${currentUser.username}`,
        createdAt: Date.now(),
      });
      console.log("senttt");

      return reply.send({ success: true });
    },
  );

  // PUT /chats/:chatId/members/:targetUserId/role — change a member's role
  // (owner only; e.g. member <-> admin). Posts a system row so the room sees
  // who was promoted/demoted.
  app.put<{
    Params: { chatId: string; targetUserId: string };
    Body: { role: "admin" | "member" };
  }>("/members/:targetUserId/role", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    const currentUser = await getOrCreateUserById(clerkUserId);
    const { chatId, targetUserId } = request.params;
    const { role } = request.body;

    const chat = await request.server.chatService.getChatById(chatId);
    if (!chat) {
      throw app.httpErrors.notFound("Chat not found");
    }
    if (chat.access === "direct") {
      throw app.httpErrors.badRequest("Cannot change roles in direct chats");
    }
    if (!request.server.chatService.isOwner(chat, currentUser.userId)) {
      throw app.httpErrors.forbidden("Only the owner can change roles");
    }
    if (role !== "admin" && role !== "member") {
      throw app.httpErrors.badRequest("Role must be 'admin' or 'member'");
    }

    const target = chat.participants.find(
      (p) => p.user.userId === targetUserId,
    );
    if (!target) {
      throw app.httpErrors.notFound("Target user not in chat");
    }
    if (target.role === "owner") {
      throw app.httpErrors.forbidden("Cannot change the owner's role");
    }
    if (targetUserId === currentUser.userId) {
      throw app.httpErrors.badRequest("You cannot change your own role");
    }
    if (target.role === role) {
      return reply.send({ success: true });
    }

    await request.server.chatService.setRole(chatId, targetUserId, role);

    const messageService = new MessageService();
    await messageService.createMessage({
      clerkUserId: clerkUserId,
      chatId,
      content:
        role === "admin"
          ? `${target.user.username} was made an admin by ${currentUser.username}`
          : `${target.user.username} is no longer an admin`,
      contentType: "system",
      event: "room-update",
    });

    // Chat-list push so open RoomDetails screens refresh their roles live.
    const roleUpdate = { userId: targetUserId, role };
    for (const participant of chat.participants) {
      app.broadcastToUser(participant.user.userId, {
        type: "room-update",
        chatId,
        updates: { roleChanged: roleUpdate },
      });
    }

    app.broadcastToChat(chatId, {
      type: "room-update",
      text:
        role === "admin"
          ? `${target.user.username} was made an admin by ${currentUser.username}`
          : `${target.user.username} is no longer an admin`,
      createdAt: Date.now(),
    });

    return reply.send({ success: true });
  });

  app.register(messagesRoutes, { prefix: "/messages" });

  // ── Encrypted dictionary ("code words") ──────────────────────────────
  // Stores/returns opaque E2E blobs only; the server never decrypts. See
  // DictionaryService for details on the trust model.

  app.get<{ Params: { chatId: string } }>(
    "/dictionary",
    async (request, reply) => {
      const clerkUserId = await getCurrentUserId(request);
      const { chatId } = request.params;
      const context = await dictionaryService.getDictionary(
        chatId,
        clerkUserId,
      );
      return reply.send(context);
    },
  );

  app.put<{ Params: { chatId: string }; Body: { dictionary?: any } }>(
    "/dictionary",
    async (request, reply) => {
      const clerkUserId = await getCurrentUserId(request);
      const { chatId } = request.params;
      const payload = request.body?.dictionary;
      const result = await dictionaryService.saveDictionary(
        chatId,
        clerkUserId,
        payload,
      );

      // Content-free ping so open chat clients re-fetch the dictionary.
      app.broadcastToChat(chatId, {
        type: "dictionary-update",
        chatId,
        version: result.version,
      });

      return reply.send(result);
    },
  );
}
