// src/hooks/requireChatParticipant.ts
import type { FastifyReply, FastifyRequest } from "fastify"; //from "fastify";
import { getAuth } from "@clerk/fastify";
import { Chat } from "../schema/chat.schema.js"; //from "../models/Chat.js"; // adjust path to your Chat model
import { getOrCreateUserById } from "../services/user.service.js"; // your helper

// src/hooks/requireChatParticipant.ts
export const requireChatParticipant = async (
  request: FastifyRequest,
  reply: FastifyReply,
) => {
  //const { userId: clerkUserId } = getAuth(request);
  const { userId: clerkUserId } = request.auth ?? {};
  console.log("Checking chat participant for user:", request);
  if (!clerkUserId) {
    reply.code(401).send({ error: "Unauthorized" });
    return;
  }

  // Get chatId from params (HTTP) or query (WebSocket)
  let chatId: string | undefined;

  if ("params" in request && request.params?.chatId) {
    chatId = request.params.chatId as string;
  } else if ("query" in request && request.query?.chatId) {
    chatId = request.query.chatId as string;
  }

  if (!chatId) {
    // Skip if no chatId (e.g. global routes)
    return;
  }

  const currentUser = await getOrCreateUserById(clerkUserId);
  if (!currentUser) {
    reply.code(404).send({ error: "User not found" });
    return;
  }

  const chat = await Chat.findById(chatId);
  if (!chat) {
    reply.code(404).send({ error: "Chat not found" });
    return;
  }

  if (!chat.participants.some((p) => p.equals(currentUser._id))) {
    reply.code(403).send({ error: "You are not a participant in this chat" });
    return;
  }

  // Attach for handlers
  (request as any).currentUser = currentUser;
  (request as any).currentChat = chat;
};
