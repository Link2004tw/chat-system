import type { FastifyInstance } from "fastify";
import { Types } from "mongoose";
import { getOrCreateUserById } from "../../services/user.service.js";
import { Chat } from "../../schema/chat.schema.js";
import { Message } from "../../schema/message.schema.js";
import { User } from "../../schema/user.schema.js";
import messagesRoutes from "../messages/messages.route.js";
import { JoinRequest } from "../../schema/chatRequest.schema.js";
import { MessageService } from "../../services/message.service.js";

interface SendMessageBody {
  content: string;
}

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

    if (!Types.ObjectId.isValid(chatId)) {
      throw app.httpErrors.badRequest("Invalid chat ID format");
    }

    const chat = await Chat.findById(chatId);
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
    const chat = await Chat.findById(chatId).populate({
      path: "participants.user",
      select: "imageUrl username userId",
    });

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
      name: updates.name,
      createdAt: Date.now(),
    });
  };

  app.put<{ Params: { chatId: string }; Body: UpdateNameBody }>(
    "/name",
    async (request, reply) => {
      const { chat, currentUser, chatId } = await validateChatAndAdmin(request);
      const { name } = request.body;

      chat.name = name;
      chat.updatedAt = new Date();
      await chat.save();

      const updatedChat = await Chat.findById(chatId)
        .populate({
          path: "participants.user",
          select: "imageUrl username userId",
        })
        .populate({
          path: "createdBy",
          select: "imageUrl username userId",
        });

      await broadcastRoomUpdate(app, chatId, { name }, currentUser);

      return reply.send({ success: true, chat: updatedChat });
    },
  );

  app.put<{ Params: { chatId: string }; Body: UpdateAccessBody }>(
    "/access",
    async (request, reply) => {
      const { chat, currentUser, chatId } = await validateChatAndAdmin(request);
      const { access, inviteCode } = request.body;

      chat.access = access;
      if (inviteCode !== undefined) chat.inviteCode = inviteCode || "";
      chat.updatedAt = new Date();
      await chat.save();

      const updatedChat = await Chat.findById(chatId)
        .populate({
          path: "participants.user",
          select: "imageUrl username userId",
        })
        .populate({
          path: "createdBy",
          select: "imageUrl username userId",
        });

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
      const { chat, currentUser, chatId } = await validateChatAndAdmin(request);
      const { canSendMessages } = request.body;

      chat.canSendMessages = canSendMessages;
      chat.updatedAt = new Date();
      await chat.save();

      const updatedChat = await Chat.findById(chatId)
        .populate({
          path: "participants.user",
          select: "imageUrl username userId",
        })
        .populate({
          path: "createdBy",
          select: "imageUrl username userId",
        });

      await broadcastRoomUpdate(app, chatId, { canSendMessages }, currentUser);

      return reply.send({ success: true, chat: updatedChat });
    },
  );

  app.get<{ Params: { chatId: string } }>("/info", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    if (!clerkUserId) {
      throw app.httpErrors.unauthorized("Authentication required");
    }
    const { chatId } = request.params;
    if (!Types.ObjectId.isValid(chatId)) {
      throw app.httpErrors.badRequest("Invalid chat ID format");
    }
    const chat = await Chat.findById(chatId)
      .populate({
        path: "participants.user",
        select: "imageUrl username userId",
      })
      .populate({
        path: "createdBy",
        select: "imageUrl username userId",
      });
    if (!chat) {
      return reply.code(404).send({ message: "Chat not found" });
    }
    const chatInfo = chat.toObject();
    const me = await User.findOne({ userId: clerkUserId });
    if (!me) {
      return reply.code(404).send({ message: "User not found" });
    }
    if (request.server.chatService.isAdmin(chat, me._id)) {
      // @ts-ignore
      chatInfo.requests = await JoinRequest.find({
        chat: chat._id,
        status: "pending",
      }).populate({
        path: "user",
        select: "userId username profileImageUrl _id",
      });
    }
    return reply.status(200).send({
      ...chatInfo,
      myRelation: chatInfo?.participants.find(
        (p) => p.user.userId === clerkUserId,
      )?.role,
    });
  });

  app.get<{ Params: { chatId: string } }>("/media", async (request, reply) => {
    const { chatId } = request.params;
    const mediaMessages =
      await request.server.messageService.getMediaMessages(chatId);
    return mediaMessages;
  });

  app.post<{ Params: { chatId: string } }>("/join", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    const user = await getOrCreateUserById(clerkUserId);
    const { chatId } = request.params;

    if (!Types.ObjectId.isValid(chatId)) {
      throw app.httpErrors.badRequest("Invalid chat ID format");
    }

    const chat = await Chat.findById(chatId);
    if (!chat) {
      throw app.httpErrors.notFound("Chat not found");
    }

    // Only public rooms can be joined freely
    if (chat.access !== "public") {
      throw app.httpErrors.forbidden("You cannot join this chat directly");
    }

    // Check if already a participant
    const participantExists = chat.participants.some((p) =>
      p.user.equals(user._id),
    );

    if (participantExists) {
      return reply.status(200).send({ message: "Already a member" });
    }

    // Add user to participants
    chat.participants.push({
      user: user._id,
      role: "member", // default role for joiners
      mutedUntil: null,
    });

    await chat.save();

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
      const chat = await Chat.findById(chatId);
      if (!chat) {
        return reply.code(404).send({ message: "Chat not found" });
      }
      if (chat.access === "direct") {
        return reply
          .code(400)
          .send({ message: "Cannot invite users to direct chats" });
      }
      const requester = chat.participants.find(
        (p) => p.user.toString() === currentUser._id.toString(),
      );

      if (!requester || !["owner", "admin"].includes(requester.role)) {
        return reply.code(403).send({ message: "Not allowed" });
      }
      const userToInvite = await User.findOne({
        username: username.trim(),
      });

      if (!userToInvite) {
        return reply.code(404).send({ message: "User not found" });
      }

      const exists = chat.participants.some(
        (p) => p.user.toString() === userToInvite._id.toString(),
      );

      if (exists) {
        return reply.code(400).send({ message: "User already in chat" });
      }
      chat.participants.push({
        user: new Types.ObjectId(userToInvite._id),
        role: "member",
      });

      chat.updatedAt = new Date();
      await chat.save();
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
              contentType: systemMessage.contentType,
              createdAt: systemMessage.createdAt.getTime(),
            }
          : undefined,
      });
      await chat.populate({
        path: "participants.user",
        select: "userId username _id status",
      });

      for (const participant of chat.participants) {
        app.broadcastToUser(participant.user.userId.toString(), {
          type: "invited",
          chatId,
          systemMessage: systemMessage
            ? {
                content: `${userToInvite ? userToInvite.username : "Unknown user"} was invited to the room by ${currentUser.username}`,
                contentType: systemMessage.contentType,
              }
            : undefined,
          createdAt: systemMessage.createdAt.getTime(),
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
      const chat = await Chat.findById(chatId);
      if (!chat) {
        return reply.code(404).send({ message: "Chat not found" });
      }

      const participantIndex = chat.participants.findIndex((p) =>
        p.user.equals(user._id),
      );
      if (participantIndex === -1) {
        return reply
          .code(400)
          .send({ message: "You are not a member of this chat" });
      }
      const leavingParticipant = chat.participants[participantIndex]!;
      if (leavingParticipant.role === "owner") {
        if (chat.participants.length === 0) {
          // Room empty → optional: delete room'
          //cleaning up the storage
          await Message.deleteMany({ chatId: chat._id });
          await chat.deleteOne();
          return reply.send({ success: true, message: "Room deleted" });
        } else {
          // Transfer ownership to first admin/member
          chat.participants[0].role = "owner";
        }
      }
      const participant = chat.participants[participantIndex];

      if (!participant) {
        throw new Error("You are not a participant in this chat");
      }
      chat.participants.splice(participantIndex, 1);
      chat.updatedAt = new Date();
      const messageService = new MessageService();

      console.log(leavingParticipant);
      const systemMessage = await messageService.createMessage({
        clerkUserId: clerkUserId,
        chatId,
        content: `${user ? user.username : "Unknown user"} left the chat`,
        contentType: "system",
        event: "leave",
      });

      app.broadcastToChat(chatId, {
        type: "leave-chat",
        text: `${user ? user.username : "Unknown user"} left the chat`,
      });
      app.broadcastToUser(clerkUserId, {
        type: "leave-chat",
        chatId,
        systemMessage: systemMessage
          ? {
              content: `${user ? user.username : "Unknown user"} left the chat`,
              contentType: systemMessage.contentType,
              createdAt: systemMessage.createdAt.getTime(),
            }
          : undefined,
      });
      await chat.save();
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

      const chat = await Chat.findById(chatId);

      if (!chat) {
        throw app.httpErrors.notFound("Chat not found");
      }

      if (chat.access !== "protected") {
        throw app.httpErrors.badRequest(
          "Join requests are only allowed for protected rooms",
        );
      }

      const isParticipant = chat.participants.some((p) =>
        p.user.equals(user._id),
      );

      if (isParticipant) {
        throw app.httpErrors.conflict("You are already a member of this chat");
      }

      const existingRequest = await JoinRequest.findOne({
        chat: chat._id,
        user: user._id,
        status: "pending",
      });

      if (existingRequest) {
        throw app.httpErrors.conflict("Join request already pending");
      }

      // 6️⃣ Create join request
      const joinRequest = await JoinRequest.create({
        chat: chat._id,
        user: user._id,
        status: "pending",
      });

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
        status: "pending",
        requestId: joinRequest._id,
      });
    } catch (err) {
      request.log.error(err, "Failed to create join request");
      throw err;
    }
  });

  // GET /chats/:chatId/requests
  app.get<{
    Params: { chatId: string };
  }>("/requests", async (request, reply) => {
    try {
      // 1️⃣ Auth
      const clerkUserId = await getCurrentUserId(request);
      const currentUser = await getOrCreateUserById(clerkUserId);

      if (!currentUser) {
        throw app.httpErrors.unauthorized("User not found");
      }

      const { chatId } = request.params;

      // 2️⃣ Fetch chat
      const chat = await Chat.findById(chatId);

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
      const me = chat.participants.find((p) => p.user.equals(currentUser._id));

      if (!me || !["admin", "owner"].includes(me.role)) {
        throw app.httpErrors.forbidden("Only admins can view join requests");
      }

      // 5️⃣ Fetch pending requests
      const requests = await JoinRequest.find({
        chat: chat._id,
        status: "pending",
      })
        .populate({
          path: "user",
          select: "userId username firstName profileImageUrl",
        })
        .sort({ createdAt: 1 }) // oldest first
        .lean();

      // 6️⃣ Format response
      return requests.map((req) => ({
        requestId: req._id.toString(),
        requestedAt: req.createdAt,
        user: {
          userId: req.user.userId,
          username: req.user.username,
          firstName: req.user.firstName,
          imageUrl: req.user.profileImageUrl,
        },
      }));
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
      const chat = await Chat.findById(chatId);
      if (!chat) {
        throw app.httpErrors.notFound("Chat not found");
      }
      const me = chat.participants.find((p) => p.user.equals(currentUser._id));
      if (!me || !["admin", "owner"].includes(me.role)) {
        throw app.httpErrors.forbidden("Only admins can manage join requests");
      }
      const joinRequest = await JoinRequest.findById(requestId);
      if (!joinRequest || !joinRequest.chat.equals(chat._id)) {
        throw app.httpErrors.notFound("Join request not found");
      }
      if (joinRequest.status !== "pending") {
        throw app.httpErrors.badRequest("Join request already processed");
      }
      if (action === "accept") {
        // Add user to chat participants
        chat.participants.push({
          user: joinRequest.user,
          role: "member",
        });
        await chat.save();
        joinRequest.status = "approved";
        await joinRequest.save();
        // Notify requester
        const requester = await User.findById(joinRequest.user);
        if (requester) {
          app.broadcastToUser(requester.userId, {
            type: "join-request-updated",
            chatId: chat._id.toString(),
            status: "accepted",
          });
        }
      } else if (action === "reject") {
        joinRequest.status = "rejected";
        await joinRequest.save();
        // Notify requester
        const requester = await User.findById(joinRequest.user);
        if (requester) {
          app.broadcastToUser(requester.userId, {
            type: "join-request-updated",
            chatId: chat._id.toString(),
            status: "rejected",
          });
        }
      } else {
        throw app.httpErrors.badRequest("Invalid action");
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
      const chat = await Chat.findById(chatId).populate({
        path: "participants.user",
        select: "userId username _id",
      });
      if (!chat) {
        return reply.code(404).send({ message: "Chat not found" });
      }

      const isAdmin = request.server.chatService.isAdmin(chat, currentUser._id);
      if (!isAdmin) {
        return reply.code(403).send({ message: "Not allowed" });
      }
      const participantIndex = chat.participants.findIndex((p) =>
        p.user.equals(targettedUserId),
      );

      if (participantIndex === -1) {
        return reply.code(404).send({ message: "Target user not in chat" });
      }

      const targetParticipant = chat.participants[participantIndex];

      // Prevent kicking the owner
      if (targetParticipant && targetParticipant.role === "owner") {
        return reply.code(403).send({ message: "Cannot kick the owner" });
      }

      // Remove participant
      chat.participants.splice(participantIndex, 1);

      chat.updatedAt = new Date();
      await chat.save();
      const messageServce = new MessageService();
      const targetUser = await User.findOne({ userId: targettedUserId });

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
              createdAt: systemMessage.createdAt.getTime(),
            }
          : undefined,
      } as any;
      app.broadcastToUser(targettedUserId, kickPayload);

      for (const participant of chat.participants) {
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
                createdAt: systemMessage.createdAt.getTime(),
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
  app.register(messagesRoutes, { prefix: "/messages" });
}
