// src/routes/chats/dm.route.ts
import type { FastifyInstance } from "fastify";
import { Types } from "mongoose";
import { Chat } from "../../schema/chat.schema.js";
import { getOrCreateUserById } from "../../services/user.service.js";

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
      currentUser.friends.includes(targetUser._id) &&
      targetUser.friends.includes(currentUser._id);

    if (!areFriends) {
      throw app.httpErrors.forbidden("You must be friends to start a DM");
    }

    const ids = [currentUser._id, targetUser._id].sort((a, b) =>
      a.toString().localeCompare(b.toString()),
    );
    const dmKey = ids.join("_");

    let chat = await Chat.findOne({ dmKey }).select("_id");
    let isNew = false;

    if (!chat) {
      chat = await Chat.create({
        access: "direct",
        participants: ids.map((id) => ({
          user: new Types.ObjectId(id),
          role: "member",
          mutedUntil: null,
        })),
        createdBy: currentUser._id,
      });
      isNew = true;
    }

    return reply.code(isNew ? 201 : 200).send({
      chatId: chat._id.toString(),
      isNew,
    });
  });

  // GET /api/dm/conversations - Get list of 1:1 chats with last message preview
  app.get("/conversations", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);

    const currentUser = await getOrCreateUserById(clerkUserId);
    if (!currentUser) {
      throw app.httpErrors.notFound("Current user not found");
    }

    // 1. Find all private chats where user is a participant
    const chats = await Chat.find({
      access: "direct",
      "participants.user": currentUser._id, // nested user field
    })
      .populate({
        path: "participants.user",
        match: { _id: { $ne: currentUser._id } }, // only the other person
        select: "_id clerkId username firstName imageUrl",
      })
      .sort({ updatedAt: -1 })
      .lean();

    // 2. Format DM conversations
    const conversations = chats.map((chat: any) => {
      // There should be only one "other" participant
      const otherParticipant = chat.participants.find(
        (p: any) => p.user && !p.user._id.equals(currentUser._id),
      );

      return {
        chatId: chat._id.toString(),
        otherUser: otherParticipant
          ? {
              clerkId: otherParticipant.user.clerkId,
              name:
                otherParticipant.user.firstName ||
                otherParticipant.user.username ||
                "User",
              imageUrl: otherParticipant.user.imageUrl,
            }
          : null,
        updatedAt: chat.updatedAt,
      };
    });

    return conversations;
  });
}
