// src/routes/chats/chats.route.ts
import type { FastifyInstance } from "fastify";
import { getOrCreateUserById } from "../../services/user.service.js";
import dmRoutes from "./dm.route.js";
import chatIdRoutes from "./chatId.route.js";
import inviteRoutes from "./invite.route.js";
import { normalizeRoomName } from "../../utils/roomName.js";

// Types for request bodies/params (great TS practice!)
interface CreateChatBody {
  name: string;
  participantIds?: string[]; // Optional additional members (Clerk IDs)
  access?: "public" | "private" | "protected";
  canSendMessages?: "everyone" | "admins";
  description?: string;
}

export default async function chatRoutes(app: FastifyInstance) {
  // Middleware to get authenticated user (reuse across routes)
  const getCurrentUserId = async (request: any) => {
    const userId = request.auth.userId;
    if (!userId) throw app.httpErrors.unauthorized("Authentication required");
    return userId;
  };

  // GET /api/chats            - raw chat views for current user (legacy)
  // GET /api/chats?since=<iso> - delta payload { chats, deletedChatIds,
  //   serverTime } for local-first sync (PLAN-local-first.md C1)
  app.get<{ Querystring: { since?: string } }>("/", async (request) => {
    const clerkUserId = await getCurrentUserId(request);

    const since = request.query.since;
    if (since === undefined || since === "") {
      const chats = await request.server.chatService.getUserChats(clerkUserId);
      return chats;
    }
    if (Number.isNaN(Date.parse(since))) {
      throw app.httpErrors.badRequest("since must be an ISO timestamp");
    }
    return request.server.chatService.getSummariesSince(
      clerkUserId,
      new Date(Date.parse(since)).toISOString(),
    );
  });

  // POST /api/chats - Create a new group chat
  app.post<{ Body: CreateChatBody }>("/", async (request, reply) => {
    const clerkUserId = await getCurrentUserId(request);
    const { participantIds = [], access, canSendMessages, description } = request.body;

    if (access && !["public", "private", "protected"].includes(access)) {
      throw app.httpErrors.badRequest("Invalid access type");
    }

    const roomName = normalizeRoomName(request.body?.name);
    if (roomName === null) {
      throw app.httpErrors.badRequest("Room name must be 1–50 characters (no newlines)");
    }

    const roomDescription = typeof description === "string" ? description.trim() : "";
    if (roomDescription.length > 300) {
      throw app.httpErrors.badRequest("Room description must be at most 300 characters");
    }

    const me = await getOrCreateUserById(clerkUserId);
    const chat = await request.server.chatService.createGroupChat(
      me._id.toString(),
      roomName,
      participantIds,
      access || "public",
      canSendMessages || "everyone",
      roomDescription,
    );

    return reply.status(201).send(chat);
  });

  app.get<{
    Params: { chatname: string };
    Querystring: { limit?: string; before?: string };
  }>("/by-name/:chatname", async (request) => {
    // 1. Get authenticated Clerk user ID
    const clerkUserId = await getCurrentUserId(request);
    if (!clerkUserId) {
      throw app.httpErrors.unauthorized("Authentication required");
    }
    // 2. Extract params and query
    const { chatname } = request.params;

    const chat = await request.server.chatService.getChatByName(chatname);
    if (chat && request.server.chatService.isUserInChat(chat, clerkUserId) === false) {
      return null;
    }
    return chat;
  });

  app.get("/all", async (request) => {
    try {
      // 1. Get current authenticated user (Clerk ID)
      const clerkUserId = await getCurrentUserId(request);

      // 2. Fetch and format the chat list (store-backed; identical shape
      //    to the old Mongoose formatting route).
      const formattedChats = await request.server.chatService.getSummaries(clerkUserId);

      return formattedChats;
    } catch (err) {
      console.error("Error fetching my-chats:", err);
      throw app.httpErrors.internalServerError("Failed to load chats");
    }
  });

  app.get("/search", async (request) => {
    const clerkUserId = await getCurrentUserId(request);
    const { q } = request.query as { q?: string };
    if (!q || q.trim().length < 2) {
      return [];
    }

    return request.server.chatService.search(q, clerkUserId);
  });

  app.register(dmRoutes, { prefix: "/dm" });
  app.register(chatIdRoutes, { prefix: "/:chatId" });
  app.register(inviteRoutes);
}
