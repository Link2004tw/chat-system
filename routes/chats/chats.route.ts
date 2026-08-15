// src/routes/chat.routes.ts
import type { FastifyInstance } from "fastify";
import { Types } from "mongoose";
import { Chat } from "../../schema/chat.schema.js";
import { getOrCreateUserById } from "../../services/user.service.js";
import dmRoutes from "./dm.route.js";
import chatIdRoutes from "./chatId.route.js";
import { decryptMessage } from "../../utils/ecryptHelper.js";
import { JoinRequest } from "../../schema/chatRequest.schema.js";

// Types for request bodies/params (great TS practice!)
interface CreateChatBody {
  name: string;
  participantIds?: string[]; // Optional additional members
  access?: "public" | "private" | "protected";
  canSendMessages?: "everyone" | "admins";
}

export default async function chatRoutes(app: FastifyInstance) {
  // Middleware to get authenticated user (reuse across routes)
  const getCurrentUserId = async (request: any) => {
    //console.log("in get currUser", request.auth);
    const userId = request.auth.userId;
    //console.log(userId);
    if (!userId) throw app.httpErrors.unauthorized("Authentication required");
    return userId;
  };

  // GET /api/chats - Get all chats for current user
  app.get("/", async (request) => {
    const clerkUserId = await getCurrentUserId(request);
    const chats = await request.server.chatService.getUserChats(clerkUserId);
    //console.log(chats);
    return chats;
  });

  // POST /api/chats - Create a new group chat
  app.post<{ Body: CreateChatBody }>("/", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    const { name, participantIds = [], access, canSendMessages } = request.body;

    if (access && !["public", "private", "protected"].includes(access)) {
      throw app.httpErrors.badRequest("Invalid access type");
    }

    if (!name?.trim()) {
      throw app.httpErrors.badRequest("Chat name is required");
    }
    console.log("Creating chat with name:", clerkUserId);
    const me = await getOrCreateUserById(clerkUserId);
    console.log("Current user:", me);
    const chat = await request.server.chatService.createGroupChat(
      me._id.toString(),
      name.trim(),
      participantIds,
      access || "public",
      canSendMessages || "everyone",
    );

    return reply.status(201).send(chat);
  });

  app.get<{
    Params: { chatname: string };
    Querystring: { limit?: string; before?: string };
  }>("/by-name/:chatname", async (request, reply) => {
    // 1. Get authenticated Clerk user ID
    const clerkUserId = await getCurrentUserId(request);
    if (!clerkUserId) {
      throw app.httpErrors.unauthorized("Authentication required");
    }
    // 2. Extract params and query
    const { chatname } = request.params;

    const chat = await request.server.chatService.getChatByName(chatname);
    if (
      chat &&
      request.server.chatService.isUserInChat(
        chat,
        new Types.ObjectId(clerkUserId),
      ) === false
    ) {
      return null;
    }
    //console.log(chat);
    return chat;
  });

  app.get("/all", async (request, reply) => {
    try {
      // 1. Get current authenticated user (Clerk ID)
      const clerkUserId = await getCurrentUserId(request);

      // 2. Find the user's MongoDB _id
      const currentUser = await getOrCreateUserById(clerkUserId);
      if (!currentUser) {
        throw app.httpErrors.notFound("User not found in database");
      }

      // 3. Fetch all chats where user is a participant
      const chats = await Chat.find({
        "participants.user": currentUser._id, // Updated for nested schema
      })
        .populate({
          path: "participants.user",
          select: "_id clerkId username firstName profileImageUrl",
        })
        .populate({
          path: "lastMessage",
          select: "content createdAt author caption contentType iv authTag",
          populate: {
            path: "author",
            select: "username profileImageUrl",
          },
        })
        .sort({ updatedAt: -1 }) // most recent first
        .lean();

      // 4. Format response
      const formattedChats = await Promise.all(
        chats.map(async (chat: any) => {
          let content = "";
          if (chat.lastMessage) {
            if (
              chat.lastMessage.contentType === "text" ||
              chat.lastMessage.contentType === "system"
            ) {
              content = decryptMessage({
                content: chat.lastMessage.content,
                iv: chat.lastMessage.iv,
                authTag: chat.lastMessage.authTag,
              });
            } else {
              content = decryptMessage({
                content: chat.lastMessage.caption,
                iv: chat.lastMessage.iv,
                authTag: chat.lastMessage.authTag,
              });
            }
          }
          const unreadCount =
            await request.server.chatService.getUnreadCountForUser(
              chat._id.toString(),
              currentUser._id,
            );
          //console.log("Unread count for chat", chat._id, "is", unreadCount);

          const base = {
            _id: chat._id.toString(),
            name: chat.name,
            access: chat.access,
            unreadCount: unreadCount,
            updatedAt: chat.updatedAt,
            lastMessage: chat.lastMessage
              ? {
                  content: content,
                  sentAt: chat.lastMessage.createdAt,
                  senderId: chat.lastMessage.author.username.toString(),
                }
              : null,
          };

          if (chat.access !== "direct") {
            // For groups: participant count and preview
            return {
              ...base,
              participantCount: chat.participants.length,
              previewMembers: chat.participants
                .slice(0, 3)
                .map(
                  (p: any) => p.user?.firstName || p.user?.username || "User",
                ),
            };
          } else {
            // For DMs: show the other user
            const other = chat.participants.find(
              (p: any) => !p.user._id.equals(currentUser._id),
            );

            return {
              ...base,
              otherUser: other
                ? {
                    clerkId: other.user.clerkId,
                    name: other.user.firstName || other.user.username || "User",
                    imageUrl: other.user.profileImageUrl,
                  }
                : null,
            };
          }
        }),
      );

      return formattedChats;
    } catch (err) {
      console.error("Error fetching my-chats:", err);
      throw app.httpErrors.internalServerError("Failed to load chats");
    }
  });

  app.get("/search", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    const { q } = request.query as { q?: string };
    console.log("Searching chats with query:", q);
    if (!q || q.trim().length < 2) {
      return [];
    }

    const currentUser = await getOrCreateUserById(clerkUserId);

    const chats = await Chat.find({
      access: { $in: ["public", "protected"] },
      name: { $regex: q, $options: "i" },
      "participants.user": { $ne: currentUser._id }, // don’t show joined rooms
    })
      .select("_id name access participants createdBy")
      .limit(10)
      .lean();

    // console.log("Found chats:", chats);
    const formattedChats = chats.map((chat) => ({
      chatId: chat._id.toString(),
      name: chat.name,
      access: chat.access,
      participantCount: chat.participants.length,
    }));
    for (const chat of formattedChats) {
      if (chat.access === "protected") {
        const isRequested = await JoinRequest.findOne({
          chat: new Types.ObjectId(chat.chatId),
          user: new Types.ObjectId(currentUser._id),
        });
        // @ts-ignore
        chat.isRequested = !!isRequested;
      }
    }
    return formattedChats;
  });

  app.register(dmRoutes, { prefix: "/dm" });
  app.register(chatIdRoutes, { prefix: "/:chatId" });
}
