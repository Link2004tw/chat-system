import type { FastifyInstance } from "fastify";
import { getOrCreateUserById } from "../../services/user.service.js";
import {
  DictionaryCoverageError,
  DictionaryVersionConflictError,
  dictionaryStore,
} from "../../db/dictionary.store.js";
import { usersStore } from "../../db/users.store.js";
import { chatsStore } from "../../db/chats.store.js";
import { messagesStore } from "../../db/messages.store.js";
import messagesRoutes from "../messages/messages.route.js";
import { requestsStore } from "../../db/requests.store.js";
import { normalizeRoomName } from "../../utils/roomName.js";
import { isValidImageUrl } from "../../utils/image-url.js";
import { broadcastSystemMessage } from "../../utils/broadcast.js";
import { checkActionLimit, limitMessage } from "../../utils/rate-limit.js";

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

    const chat = await chatsStore.getChatById(chatId);
    if (!chat) {
      throw app.httpErrors.notFound("Chat not found");
    }

    if (chat.access === "direct") {
      throw app.httpErrors.badRequest("Cannot update direct message chats");
    }

    const isAdmin = chatsStore.isAdmin(chat, currentUser._id);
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
    const chat = await chatsStore.getChatById(chatId);

    for (const participant of chat!.participants) {
      app.broadcastToUser(participant.user.userId.toString(), {
        type: "room-update",
        chatId,
        updates,
      });
    }

    const systemMessage = await messagesStore.createMessage({
      clerkUserId: currentUser.userId,
      chatId,
      content: `${currentUser.username} updated the room`,
      contentType: "system",
      event: "room-update",
      // Admin notices must not become the chat's last message.
      bumpLastMessage: false,
    });

    broadcastSystemMessage(app, chatId, systemMessage);
  };

  // Broadcasts a persisted system message to the room socket as a regular
  // `message` frame carrying the REAL message id. The live row and the
  // history-replay of the same row then share an identity, so the client
  // dedupes them (a separate live `room-update`/`kick` event plus a later
  // history replay produced two "… updated the room" rows).
  // (Helper moved to utils/broadcast.ts — see broadcastSystemMessage.)

  app.put<{ Params: { chatId: string }; Body: UpdateNameBody }>("/name", async (request, reply) => {
    const { currentUser, chatId } = await validateChatAndAdmin(request);

    const name = normalizeRoomName(request.body?.name);
    if (name === null) {
      throw app.httpErrors.badRequest("Room name must be 1–50 characters (no newlines)");
    }

    const updatedChat = await app.chatService.setChatName(chatId, name);

    await broadcastRoomUpdate(app, chatId, { name }, currentUser);

    return reply.send({ success: true, chat: updatedChat });
  });

  app.put<{ Params: { chatId: string }; Body: UpdateAccessBody }>(
    "/access",
    async (request, reply) => {
      const { currentUser, chatId } = await validateChatAndAdmin(request);
      const { access, inviteCode } = request.body;

      if (access === "direct") {
        throw app.httpErrors.badRequest("Cannot set direct access");
      }

      const updatedChat = await app.chatService.setChatAccess(chatId, access, inviteCode);

      await broadcastRoomUpdate(app, chatId, { access, inviteCode: inviteCode || "" }, currentUser);

      return reply.send({ success: true, chat: updatedChat });
    },
  );

  app.put<{ Params: { chatId: string }; Body: UpdateCanSendMessageBody }>(
    "/canSendMessage",
    async (request, reply) => {
      const { currentUser, chatId } = await validateChatAndAdmin(request);
      const { canSendMessages } = request.body;

      const updatedChat = await app.chatService.setChatSendPolicy(chatId, canSendMessages);

      await broadcastRoomUpdate(app, chatId, { canSendMessages }, currentUser);

      return reply.send({ success: true, chat: updatedChat });
    },
  );

  // ── Admin mute / unmute (any member except owner) ────────────────────
  const MUTE_DURATIONS_MS = { "8h": 8 * 3600e3, "1w": 7 * 24 * 3600e3 } as const;
  const foreverMs = 100 * 365 * 24 * 3600 * 1000; // 100 years

  app.put<{ Params: { chatId: string; userId: string }; Body: { duration: "8h" | "1w" | "forever" } }>(
    "/members/:userId/mute",
    async (request, reply) => {
      const { currentUser, chatId, chat } = await validateChatAndAdmin(request);
      const { duration } = request.body ?? {};

      const target = chat.participants.find((p) => p.user.userId === request.params.userId);
      if (!target) return reply.code(404).send({ error: "Member not found" });
      if (target.role === "owner") return reply.code(400).send({ error: "Cannot mute the owner" });

      let mutedUntil: string;
      if (duration === "forever") {
        mutedUntil = new Date(Date.now() + foreverMs).toISOString();
      } else {
        const ms = MUTE_DURATIONS_MS[duration!];
        if (!ms) return reply.code(400).send({ error: "duration must be 8h, 1w, or forever" });
        mutedUntil = new Date(Date.now() + ms).toISOString();
      }

      await app.chatService.setMemberMuted(chatId, target.user.userId, mutedUntil);

      // System message (bumpLastMessage false — we don't want these in chat history).
      const muteEvent = await messagesStore.createMessage({
        clerkUserId: currentUser.userId,
        chatId,
        content: `${target.user.username} was muted for ${duration === "forever" ? "forever" : duration} by ${currentUser.username}`,
        contentType: "system",
        event: "mute",
        bumpLastMessage: false,
      });
      broadcastSystemMessage(app, chatId, muteEvent);

      // Let the muted user's open room refresh its input state immediately.
      await broadcastRoomUpdate(app, chatId, { memberMuted: { userId: target.user.userId, mutedUntil } }, currentUser);

      return reply.send({ success: true });
    },
  );

  app.delete<{ Params: { chatId: string; userId: string } }>(
    "/members/:userId/mute",
    async (request, reply) => {
      const { currentUser, chatId, chat } = await validateChatAndAdmin(request);

      const target = chat.participants.find((p) => p.user.userId === request.params.userId);
      if (!target) return reply.code(404).send({ error: "Member not found" });

      await app.chatService.setMemberMuted(chatId, target.user.userId, null);

      const unmuteEvent = await messagesStore.createMessage({
        clerkUserId: currentUser.userId,
        chatId,
        content: `${target.user.username} was unmuted by ${currentUser.username}`,
        contentType: "system",
        event: "unmute",
        bumpLastMessage: false,
      });
      broadcastSystemMessage(app, chatId, unmuteEvent);
      await broadcastRoomUpdate(app, chatId, { memberUnmuted: { userId: target.user.userId } }, currentUser);

      return reply.send({ success: true });
    },
  );

  // ── Self-mute: per-user notification mute (any member, any access) ───
  // Duration-based (8h / 1d / 1w / forever). Broadcasts `room-update
  // { mutedByUser, selfMutedUntil }` to SELF only so other open clients on
  // the same account refresh their bell state. Other members are unaffected
  // — self-mute suppresses push only, never reading/sending.
  const SELF_MUTE_DURATIONS_MS = {
    "8h": 8 * 3600e3,
    "1d": 24 * 3600e3,
    "1w": 7 * 24 * 3600e3,
    forever: foreverMs,
  } as const;

  app.put<{ Params: { chatId: string }; Body: { duration?: keyof typeof SELF_MUTE_DURATIONS_MS } }>(
    "/mute-me",
    async (request, reply) => {
      const { chatId } = request.params;
      const clerkUserId = await getCurrentUserId(request);
      const chat = await chatsStore.getChatById(chatId);
      if (!chat) throw app.httpErrors.notFound("Chat not found");
      if (!chat.participants.some((p) => p.user.userId === clerkUserId)) {
        throw app.httpErrors.forbidden("Not a member");
      }
      const duration = request.body?.duration ?? "forever";
      const ms = SELF_MUTE_DURATIONS_MS[duration];
      if (!ms) {
        return reply.code(400).send({ error: "duration must be 8h, 1d, 1w, or forever" });
      }
      const selfMutedUntil = new Date(Date.now() + ms).toISOString();
      await app.chatService.setSelfMuted(chatId, clerkUserId, selfMutedUntil);
      app.broadcastToUser(clerkUserId, {
        type: "room-update",
        chatId,
        updates: { mutedByUser: true, selfMutedUntil },
      });
      return reply.send({ success: true, mutedByUser: true, selfMutedUntil });
    },
  );

  app.delete<{ Params: { chatId: string } }>("/mute-me", async (request, reply) => {
    const { chatId } = request.params;
    const clerkUserId = await getCurrentUserId(request);
    const chat = await chatsStore.getChatById(chatId);
    if (!chat) throw app.httpErrors.notFound("Chat not found");
    if (!chat.participants.some((p) => p.user.userId === clerkUserId)) {
      throw app.httpErrors.forbidden("Not a member");
    }
    await app.chatService.setSelfMuted(chatId, clerkUserId, null);
    app.broadcastToUser(clerkUserId, {
      type: "room-update",
      chatId,
      updates: { mutedByUser: false, selfMutedUntil: null },
    });
    return reply.send({ success: true, mutedByUser: false, selfMutedUntil: null });
  });

  interface UpdatePictureBody {
    pictureUrl: string;
  }

  app.put<{ Params: { chatId: string }; Body: UpdatePictureBody }>(
    "/picture",
    async (request, reply) => {
      const { currentUser, chatId } = await validateChatAndAdmin(request);
      const { pictureUrl } = request.body;

      // M5: only store http(s) URLs ("" clears the picture). Junk or hostile
      // schemes would otherwise be persisted and broadcast to every member.
      if (typeof pictureUrl !== "string" || !isValidImageUrl(pictureUrl)) {
        return reply
          .code(400)
          .send({ error: "pictureUrl must be an empty string or an http(s) URL" });
      }

      const updatedChat = await app.chatService.setChatPicture(chatId, pictureUrl);

      await broadcastRoomUpdate(app, chatId, { pictureUrl }, currentUser);

      return reply.send({ success: true, chat: updatedChat });
    },
  );

  app.put<{ Params: { chatId: string }; Body: { description?: string } }>(
    "/description",
    async (request, reply) => {
      const { currentUser, chatId } = await validateChatAndAdmin(request);
      const description =
        typeof request.body?.description === "string" ? request.body.description.trim() : "";
      if (description.length > 300) {
        return reply.code(400).send({ error: "description must be at most 300 characters" });
      }

      const updatedChat = await app.chatService.setChatDescription(chatId, description);

      await broadcastRoomUpdate(app, chatId, { description }, currentUser);

      return reply.send({ success: true, chat: updatedChat });
    },
  );

  app.get<{ Params: { chatId: string } }>("/info", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    if (!clerkUserId) {
      throw app.httpErrors.unauthorized("Authentication required");
    }
    const { chatId } = request.params;
    let chat = await chatsStore.getChatById(chatId);
    if (!chat) {
      return reply.code(404).send({ message: "Chat not found" });
    }
    // Membership gate: only members may inspect a room's details. Public
    // rooms stay visible to non-members (they can join freely), but DMs,
    // private and protected rooms must not leak participant data.
    if (!chatsStore.isUserInChat(chat, clerkUserId) && chat.access !== "public") {
      throw app.httpErrors.forbidden("You are not a member of this chat");
    }
    // Self-healing lock: a legacy DM (pre-unfriend-lock data, a partial
    // removeFriend failure) still says "everyone" and clients render an
    // enabled input, while sends are denied by the runtime friendship gate.
    // The first member read flips the policy permanently and pushes the
    // room-update so open rooms lock their inputs live.
    if (chat.access === "direct") {
      const locked = await chatsStore.ensureDirectChatSendPolicy(chat);
      if (locked) {
        const updated = await chatsStore.getChatById(chatId);
        if (updated) {
          chat = updated;
          for (const participant of chat.participants) {
            app.broadcastToUser(participant.user.userId.toString(), {
              type: "room-update",
              chatId,
              updates: { canSendMessages: "admins" },
            });
          }
        }
      }
    }
    const chatInfo: any = { ...chat };
    const me = await usersStore.getUserByClerkId(clerkUserId);
    if (!me) {
      return reply.code(404).send({ message: "User not found" });
    }
    if (chatsStore.isAdmin(chat, me._id)) {
      chatInfo.requests = await requestsStore.getJoinRequests(chatId);
    }
    return reply.status(200).send({
      ...chatInfo,
      myRelation: chatInfo?.participants.find((p: any) => p.user.userId === clerkUserId)?.role,
    });
  });

  app.get<{ Params: { chatId: string } }>("/media", async (request) => {
    const clerkUserId = await getCurrentUserId(request);
    const { chatId } = request.params;
    const chat = await chatsStore.getChatById(chatId);
    if (!chat) {
      throw app.httpErrors.notFound("Chat not found");
    }
    // Membership gate: media (Cloudinary URLs + decrypted captions) is only
    // served to members, for every access type. Non-members of public rooms
    // can join first via POST /chats/:chatId/join.
    if (!chatsStore.isUserInChat(chat, clerkUserId)) {
      throw app.httpErrors.forbidden("You are not a member of this chat");
    }
    const mediaMessages = await messagesStore.getMediaMessages(chatId);
    return mediaMessages;
  });

  app.post<{ Params: { chatId: string } }>("/join", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    const user = await getOrCreateUserById(clerkUserId);
    const { chatId } = request.params;

    const chat = await chatsStore.getChatById(chatId);
    if (!chat) {
      throw app.httpErrors.notFound("Chat not found");
    }

    // Only public rooms can be joined freely
    if (chat.access !== "public") {
      throw app.httpErrors.forbidden("You cannot join this chat directly");
    }

    // Check if already a participant
    const participantExists = chat.participants.some((p) => p.user.userId === user.userId);

    if (participantExists) {
      return reply.status(200).send({ message: "Already a member" });
    }

    // Reject if the room creator has blocked the joiner.
    const blocked = await usersStore.isBlocked(chat.createdBy, user.userId);
    if (blocked) {
      throw app.httpErrors.forbidden("You cannot join this room");
    }

    await app.chatService.joinChat(chatId, user.userId);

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
      const chat = await chatsStore.getChatById(chatId);
      if (!chat) {
        return reply.code(404).send({ message: "Chat not found" });
      }
      if (chat.access === "direct") {
        return reply.code(400).send({ message: "Cannot invite users to direct chats" });
      }
      const requester = chat.participants.find((p) => p.user.userId === currentUser.userId);

      if (!requester || !["owner", "admin"].includes(requester.role)) {
        return reply.code(403).send({ message: "Not allowed" });
      }

      // Spec §14: max 20 room invites per hour per user.
      const inviteLimit = await checkActionLimit("invite", currentUser.userId);
      if (!inviteLimit.allowed) {
        reply.header("Retry-After", inviteLimit.retryAfterSeconds);
        return reply.code(429).send({ message: limitMessage("invite") });
      }

      const userToInvite = await usersStore.getUserByUsername(username.trim());

      if (!userToInvite) {
        return reply.code(404).send({ message: "User not found" });
      }

      const exists = chat.participants.some((p) => p.user.userId === userToInvite.userId);

      if (exists) {
        return reply.code(400).send({ message: "User already in chat" });
      }

      // Spec §14: blocks gate invites. Target-blocked-inviter reuses the
      // generic invite rejection so being blocked isn't distinguishable;
      // inviter-blocked-target says so plainly.
      if (await usersStore.isBlocked(userToInvite.userId, currentUser.userId)) {
        return reply.code(403).send({ message: "Only friends can be invited to rooms" });
      }
      if (await usersStore.isBlocked(currentUser.userId, userToInvite.userId)) {
        return reply.code(400).send({ message: "You blocked this user" });
      }

      // Phase 16: only friends can be added to rooms — enforced server-side
      // so no client can invite a stranger (invite links/public join are
      // self-join mechanisms and stay out of this rule).
      if (!currentUser.friends.includes(userToInvite.userId)) {
        return reply.code(403).send({ message: "Only friends can be invited to rooms" });
      }
      await app.chatService.joinChat(chatId, userToInvite.userId);

      const systemMessage = await messagesStore.createMessage({
        clerkUserId: clerkUserId,
        chatId,
        content: `${userToInvite ? userToInvite.username : "Unknown user"} was invited to the room by ${currentUser.username}`,
        contentType: "system",
        event: "invite",
        // Admin notices must not become the chat's last message.
        bumpLastMessage: false,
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
      const updatedChat = await chatsStore.getChatById(chatId);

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

  app.delete<{ Params: { chatId: string } }>("/leave", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    const user = await getOrCreateUserById(clerkUserId);
    const { chatId } = request.params;
    const chat = await chatsStore.getChatById(chatId);
    if (!chat) {
      return reply.code(404).send({ message: "Chat not found" });
    }

    const leavingParticipant = chat.participants.find((p) => p.user.userId === user.userId);
    if (!leavingParticipant) {
      return reply.code(400).send({ message: "You are not a member of this chat" });
    }
    const wasOwner = leavingParticipant.role === "owner";
    const remaining = chat.participants.filter((p) => p.user.userId !== user.userId);

    await app.chatService.leaveChat(chatId, user.userId);

    if (wasOwner) {
      if (remaining.length === 0) {
        // Room empty → delete room
        await app.chatService.destroyChat(chatId);
        return reply.send({ success: true, message: "Room deleted" });
      } else {
        // Transfer ownership to first admin/member
        await app.chatService.promoteMember(chatId, remaining[0]!.user.userId);
      }
    }

    // The leaving user's chat list removes the chat (the "X left the
    // chat" system message is no longer persisted or broadcast).
    app.broadcastToUser(clerkUserId, {
      type: "leave-chat",
      chatId,
    });
    return reply.send({ success: true });
  });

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

      const chat = await chatsStore.getChatById(chatId);

      if (!chat) {
        throw app.httpErrors.notFound("Chat not found");
      }

      if (chat.access !== "protected") {
        throw app.httpErrors.badRequest("Join requests are only allowed for protected rooms");
      }

      // Reject if the room creator has blocked the requester.
      const blocked = await usersStore.isBlocked(chat.createdBy, user.userId);
      if (blocked) {
        throw app.httpErrors.forbidden("You cannot join this room");
      }

      const isParticipant = chat.participants.some((p) => p.user.userId === user.userId);

      if (isParticipant) {
        throw app.httpErrors.conflict("You are already a member of this chat");
      }

      // Spec §14: max 5 join requests per hour per user.
      const jrLimit = await checkActionLimit("join-request", clerkUserId!);
      if (!jrLimit.allowed) {
        reply.header("Retry-After", jrLimit.retryAfterSeconds);
        return reply.code(429).send({ message: limitMessage("join-request") });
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
      const chat = await chatsStore.getChatById(chatId);

      if (!chat) {
        throw app.httpErrors.notFound("Chat not found");
      }

      // 3️⃣ Ensure protected
      if (chat.access !== "protected") {
        throw app.httpErrors.badRequest("Join requests are only available for protected chats");
      }

      // 4️⃣ Check admin / owner
      const me = chat.participants.find((p) => p.user.userId === currentUser.userId);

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
      const chat = await chatsStore.getChatById(chatId);
      if (!chat) {
        throw app.httpErrors.notFound("Chat not found");
      }
      const me = chat.participants.find((p) => p.user.userId === currentUser.userId);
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
      const chat = await chatsStore.getChatById(chatId);
      if (!chat) {
        return reply.code(404).send({ message: "Chat not found" });
      }

      const isAdmin = chatsStore.isAdmin(chat, currentUser.userId);
      if (!isAdmin) {
        return reply.code(403).send({ message: "Not allowed" });
      }
      const targetParticipant = chat.participants.find((p) => p.user.userId === targettedUserId);

      if (!targetParticipant) {
        return reply.code(404).send({ message: "Target user not in chat" });
      }

      // Prevent kicking the owner
      if (targetParticipant.role === "owner") {
        return reply.code(403).send({ message: "Cannot kick the owner" });
      }

      await app.chatService.leaveChat(chatId, targettedUserId);
    // Server-side enforcement: drop the kicked user's open sockets so they
    // lose the write path immediately (the stale-snapshot class of bug).
    app.closeSocketsFor(chatId, targettedUserId);

      const targetUser = await usersStore.getUserByClerkId(targettedUserId);

      const systemMessage = await messagesStore.createMessage({
        clerkUserId: clerkUserId,
        chatId,
        content: `${targetUser ? targetUser.username : "Unknown user"} was kicked from the room by ${currentUser.username}`,
        contentType: "system",
        event: "kick",
        // Admin notices must not become the chat's last message.
        bumpLastMessage: false,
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

      const updatedChat = await chatsStore.getChatById(chatId);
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
        app.broadcastToUser(participant.user.userId.toString(), kickBroadcastPayload);
      }

      broadcastSystemMessage(app, chatId, systemMessage);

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

    const chat = await chatsStore.getChatById(chatId);
    if (!chat) {
      throw app.httpErrors.notFound("Chat not found");
    }
    if (chat.access === "direct") {
      throw app.httpErrors.badRequest("Cannot change roles in direct chats");
    }
    if (!chatsStore.isOwner(chat, currentUser.userId)) {
      throw app.httpErrors.forbidden("Only the owner can change roles");
    }
    if (role !== "admin" && role !== "member") {
      throw app.httpErrors.badRequest("Role must be 'admin' or 'member'");
    }

    const target = chat.participants.find((p) => p.user.userId === targetUserId);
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

    await app.chatService.setRole(chatId, targetUserId, role);

    const systemMessage = await messagesStore.createMessage({
      clerkUserId: clerkUserId,
      chatId,
      content:
        role === "admin"
          ? `${target.user.username} was made an admin by ${currentUser.username}`
          : `${target.user.username} is no longer an admin`,
      contentType: "system",
      event: "room-update",
      // Admin notices must not become the chat's last message.
      bumpLastMessage: false,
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

    broadcastSystemMessage(app, chatId, systemMessage);

    return reply.send({ success: true });
  });

  app.register(messagesRoutes, { prefix: "/messages" });

  // ── Encrypted dictionary ("code words") ──────────────────────────────
  // Stores/returns opaque E2E blobs only; the server never decrypts. See
  // `db/dictionary.store.ts` for the trust model.

  app.get<{ Params: { chatId: string } }>("/dictionary", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    const { chatId } = request.params;
    const context = await dictionaryStore.getDictionary(chatId, clerkUserId);
    return reply.send(context);
  });

  app.put<{ Params: { chatId: string }; Body: { dictionary?: any } }>(
    "/dictionary",
    async (request, reply) => {
      const clerkUserId = await getCurrentUserId(request);
      const { chatId } = request.params;
      const payload = request.body?.dictionary;
      let result: { version: number };
      try {
        result = await dictionaryStore.saveDictionary(chatId, clerkUserId, payload);
      } catch (err) {
        if (err instanceof DictionaryCoverageError) {
          // The saver's participant view was stale or incomplete — this is
          // not a version race; retrying blind won't fix it. 422 so the
          // client surfaces the real problem instead of merge-retrying.
          return reply.code(422).send({ error: err.message });
        }
        if (err instanceof DictionaryVersionConflictError) {
          // A concurrent save won — the client should re-fetch, merge and retry.
          return reply.code(409).send({ error: err.message });
        }
        throw err;
      }

      // Content-free ping so open chat clients re-fetch the dictionary.
      app.broadcastToChat(chatId, {
        type: "dictionary-update",
        chatId,
        version: result.version,
      });

      // Also notify members via their chat-list sockets so clients not
      // currently in the room can invalidate the dictionary provider.
      const chat = await chatsStore.getChatById(chatId);
      if (chat) {
        for (const participant of chat.participants) {
          const userId = participant.user.userId.toString();
          if (userId !== clerkUserId) {
            app.broadcastToUser(userId, {
              type: "dictionary-update",
              chatId,
              version: result.version,
            });
          }
        }
      }

      return reply.send(result);
    },
  );
}
