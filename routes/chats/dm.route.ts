// src/routes/chats/dm.route.ts
import type { FastifyInstance } from "fastify";
import { getOrCreateUserById } from "../../services/user.service.js";
import { usersStore } from "../../db/users.store.js";

export default async function dmRoutes(app: FastifyInstance) {
  // Middleware to get authenticated user
  const getCurrentUserId = async (request: any) => {
    const userId = request.auth.userId;
    if (!userId) throw app.httpErrors.unauthorized("Authentication required");
    return userId;
  };

  // POST /api/dm/start - Start a new DM conversation
  app.post<{ Body: { userId: string } }>("/start", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    const { userId } = request.body;

    if (userId === clerkUserId) {
      throw app.httpErrors.badRequest("You can't start a DM with yourself");
    }

    const [currentUser, targetUser] = await Promise.all([
      getOrCreateUserById(clerkUserId),
      getOrCreateUserById(userId),
    ]);

    const areFriends =
      currentUser.friends.includes(targetUser._id) && targetUser.friends.includes(currentUser._id);

    if (!areFriends) {
      console.log(
        `[dm] User ${currentUser.username} (${currentUser.userId}) attempted to DM ${targetUser.username} (${targetUser.userId}) but they are not friends`,
      );
      throw app.httpErrors.forbidden("You must be friends to start a DM");
    }

    // Spec §14: blocks gate new DM creation in both directions. If the
    // TARGET has blocked the initiator, respond exactly like non-friends so
    // being blocked stays indistinguishable; if the INITIATOR did the
    // blocking, say so plainly (it's their own action).
    if (await usersStore.isBlocked(userId, clerkUserId)) {
      throw app.httpErrors.forbidden("You must be friends to start a DM");
    }
    if (await usersStore.isBlocked(clerkUserId, userId)) {
      throw app.httpErrors.badRequest("Unblock this user before messaging them");
    }

    // CouchDB DMs use the sorted Clerk-ID pair as the doc id, so a
    // get-or-create is atomic. Check existence to report `isNew`.
    const dmKey = [clerkUserId, userId].sort().join("_");
    const existing = await request.server.chatService.getChatById(dmKey);
    let isNew = false;
    if (!existing) {
      await request.server.chatService.getOrCreateDMIds(clerkUserId, userId);
      isNew = true;
    }

    return reply.code(isNew ? 201 : 200).send({
      chatId: dmKey,
      isNew,
    });
  });

  // GET /api/dm/conversations - Get list of 1:1 chats with last message preview
  app.get("/conversations", async (request) => {
    const clerkUserId = await getCurrentUserId(request);

    const currentUser = await getOrCreateUserById(clerkUserId);
    if (!currentUser) {
      throw app.httpErrors.notFound("Current user not found");
    }

    // 1. Find all private chats where user is a participant
    const chats = await request.server.chatService.getUserChats(clerkUserId);
    const dms = chats
      .filter((chat: any) => chat.access === "direct")
      .sort((a: any, b: any) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

    // 2. Format DM conversations
    const conversations = dms.map((chat: any) => {
      // There should be only one "other" participant
      const otherParticipant = chat.participants.find((p: any) => p.user.userId !== clerkUserId);

      return {
        chatId: chat._id,
        otherUser: otherParticipant
          ? {
              clerkId: otherParticipant.user.userId,
              name: otherParticipant.user.username || "User",
              imageUrl: otherParticipant.user.profileImageUrl || null,
            }
          : null,
        updatedAt: chat.updatedAt,
      };
    });

    return conversations;
  });
}
