// src/routes/chats/invite.route.ts
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { getOrCreateUserById } from "../../services/user.service.js";
import { chatsStore } from "../../db/chats.store.js";
import { messagesStore } from "../../db/messages.store.js";
import { usersStore } from "../../db/users.store.js";

/**
 * Builds the shareable link string for an invite [code]. When
 * `INVITE_LINK_BASE` is set (e.g. `https://chat.example.com`) the link is a
 * proper HTTPS deep link; otherwise it falls back to the `chatapp://` custom
 * scheme. The Flutter client deep-link parser accepts both, and the raw code
 * itself is always a working fallback (paste-to-join).
 */
function inviteLinkFor(code: string): string {
  const base = process.env.INVITE_LINK_BASE?.trim().replace(/\/+$/, "");
  return base ? `${base}/join/${code}` : `chatapp://join/${code}`;
}

export default async function inviteRoutes(app: FastifyInstance) {
  const getCurrentUserId = async (request: any) => {
    const userId = request.auth.userId;
    if (!userId) throw app.httpErrors.unauthorized("Authentication required");
    return userId;
  };

  // POST /api/chats/:chatId/invite-link — generate (or regenerate) the
  // room's invite code. Admin only; direct chats can't be linked.
  app.post<{ Params: { chatId: string } }>("/:chatId/invite-link", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    const currentUser = await getOrCreateUserById(clerkUserId);
    const { chatId } = request.params;

    const chat = await chatsStore.getChatById(chatId);
    if (!chat) throw app.httpErrors.notFound("Chat not found");
    if (chat.access === "direct") {
      throw app.httpErrors.badRequest("Cannot create invite links for direct chats");
    }
    if (!chatsStore.isAdmin(chat, currentUser.userId)) {
      throw app.httpErrors.forbidden("Only admins can create invite links");
    }

    const code = randomUUID();
    const updated = await chatsStore.setInviteCode(chatId, code);

    return reply.send({
      code,
      url: inviteLinkFor(code),
      chatId,
      inviteCode: updated.inviteCode,
    });
  });

  // DELETE /api/chats/:chatId/invite-link — revoke the link (admin only).
  // The code is cleared, so the old link stops working immediately.
  app.delete<{ Params: { chatId: string } }>("/:chatId/invite-link", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    const currentUser = await getOrCreateUserById(clerkUserId);
    const { chatId } = request.params;

    const chat = await chatsStore.getChatById(chatId);
    if (!chat) throw app.httpErrors.notFound("Chat not found");
    if (chat.access === "direct") {
      throw app.httpErrors.badRequest("Cannot revoke invite links for direct chats");
    }
    if (!chatsStore.isAdmin(chat, currentUser.userId)) {
      throw app.httpErrors.forbidden("Only admins can revoke invite links");
    }

    await chatsStore.setInviteCode(chatId, null);
    return reply.send({ success: true });
  });

  // GET /api/chats/invite/:code — preview a room from its invite code
  // (name / access / member count only — no participant list leak). Any
  // signed-in user can preview; joining is a separate step.
  app.get<{ Params: { code: string } }>("/invite/:code", async (request, reply) => {
    await getCurrentUserId(request);
    const { code } = request.params;
    const chat = await chatsStore.getChatByInviteCode(code);
    if (!chat) return reply.code(404).send({ message: "Invite code not found" });
    return {
      chatId: chat._id,
      name: chat.name || null,
      access: chat.access,
      participantCount: chat.participants.length,
    };
  });

  // POST /api/chats/invite/:code/join — join a room via its invite code.
  // Bypasses the public-only / protected-approval gates (that's the point of
  // a link). Already a member → 200 with `alreadyMember: true`.
  app.post<{ Params: { code: string } }>("/invite/:code/join", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    const user = await getOrCreateUserById(clerkUserId);
    const { code } = request.params;

    const chat = await chatsStore.getChatByInviteCode(code);
    if (!chat) return reply.code(404).send({ message: "Invite code not found" });

    const exists = chat.participants.some((p) => p.user.userId === user.userId);
    if (exists) {
      return reply.send({ chatId: chat._id, alreadyMember: true });
    }

    // Reject if the room creator has blocked the joiner.
    const blocked = await usersStore.isBlocked(chat.createdBy, user.userId);
    if (blocked) {
      return reply.code(403).send({ message: "You cannot join this room" });
    }

    await chatsStore.addMember(chat._id, user.userId, "member");

    const systemMessage = await messagesStore.createMessage({
      clerkUserId: user.userId,
      chatId: chat._id,
      content: `${user.username} joined the room via an invite link`,
      contentType: "system",
      event: "join",
      // Admin notices must not become the chat's last message.
      bumpLastMessage: false,
    });

    const updatedChat = await chatsStore.getChatById(chat._id);
    for (const participant of updatedChat?.participants ?? []) {
      app.broadcastToUser(participant.user.userId, {
        type: "invited",
        chatId: chat._id,
        systemMessage: systemMessage
          ? {
              content: `${user.username} joined via an invite link`,
              contentType: "system",
              createdAt: new Date(systemMessage.createdAt).getTime(),
            }
          : undefined,
      });
    }
    app.broadcastToChat(chat._id, {
      type: "invited",
      text: `${user.username} joined the room via an invite link`,
      createdAt: Date.now(),
    });

    return reply.status(201).send({ chatId: chat._id, alreadyMember: false });
  });
}