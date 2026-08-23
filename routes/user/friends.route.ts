import type { FastifyInstance, FastifyRequest } from "fastify";
import { getAuth } from "@clerk/fastify";
import { requestsStore } from "../../db/requests.store.js";
import { RequestError } from "../../db/requests.store.js";
import { usersStore } from "../../db/users.store.js";
import { chatsStore } from "../../db/chats.store.js";
import { broadcastSystemMessage } from "../../utils/broadcast.js";
import { sendFriendRequestPush } from "../../services/push.service.js";
import { checkActionLimit, limitMessage } from "../../utils/rate-limit.js";

type AuthenticatedRequest = FastifyRequest & {
  userId: string; // we'll get it from clerk in preHandler
};

/** Maps store RequestError codes to HTTP responses. */
function requestErrorHttp(
  err: unknown,
  reply: { code: (c: number) => { send: (b: unknown) => unknown } },
) {
  if (err instanceof RequestError) {
    switch (err.code) {
      case "self":
        return reply.code(400).send({ error: "Cannot send request to yourself" });
      case "already-friends":
        return reply.code(400).send({ error: "Already friends" });
      case "already-pending":
        return reply.code(409).send({ error: "Friend request already exists" });
      case "already-processed":
        return reply.code(400).send({ error: "Request already processed" });
      case "not-authorized":
        return reply.code(403).send({ error: "Not authorized" });
      case "not-found":
        return reply.code(404).send({ error: "Not found" });
      default:
        return reply.code(400).send({ error: err.message });
    }
  }
  return undefined;
}

/** The other party as the client's `ChatUser` ref for friend event payloads. */
async function toUserRef(clerkId: string): Promise<{
  clerkId: string;
  username: string;
  profileImageUrl?: string;
}> {
  const u = await usersStore.getUserByClerkId(clerkId);
  return {
    clerkId,
    username: u?.username ?? "Unknown",
    ...(u?.profileImageUrl ? { profileImageUrl: u.profileImageUrl } : {}),
  };
}

export default async function friendRoutes(app: FastifyInstance) {
  // ────────────────────────────────────────────────
  //   Middleware / preHandler to attach clerk userId
  // ────────────────────────────────────────────────
  const requireAuthAndAttachUser = async (req: any, reply: any) => {
    const { userId } = getAuth(req);
    if (!userId) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    req.userId = userId; // attach for convenience
  };

  // ────────────────────────────────────────────────
  // 1. GET /friends → My friends
  // ────────────────────────────────────────────────
  app.get("/", { preHandler: requireAuthAndAttachUser }, async (req, reply) => {
    try {
      const userId = (req as AuthenticatedRequest).userId;
      return await requestsStore.getFriends(userId);
    } catch (err) {
      req.log.error(err);
      return reply.code(500).send({ error: "Failed to fetch friends" });
    }
  });

  app.get("/count", { preHandler: requireAuthAndAttachUser }, async (req, reply) => {
    try {
      const userId = (req as AuthenticatedRequest).userId;
      const friendCount = await requestsStore.getFriendCount(userId);
      return { friendCount: friendCount || 0 };
    } catch (err) {
      req.log.error(err);
      return reply.code(500).send({ error: "Failed to fetch friend count" });
    }
  });

  // friend profile by clerkId
  app.get("/:clerkId", { preHandler: requireAuthAndAttachUser }, async (req, reply) => {
    try {
      const userId = (req as AuthenticatedRequest).userId;
      const targetClerkId = (req.params as { clerkId: string }).clerkId;

      const me = await usersStore.getUserByClerkId(userId);
      if (!me) {
        console.log("User not found for clerkId:", userId);
        return reply.code(404).send({ error: "User not found" });
      }
      const friend = await usersStore.getUserByClerkId(targetClerkId);
      if (!friend) {
        console.log("Friend not found for clerkId:", targetClerkId);
        return reply.code(404).send({ error: "Friend not found" });
      }
      const isFriend = me.friends.includes(targetClerkId);
      if (!isFriend) {
        return reply.code(403).send({ error: "Not friends with this user" });
      }
      return friend;
    } catch (err) {
      req.log.error(err);
      return reply.code(500).send({ error: "Failed to fetch friend profile" });
    }
  });

  // ── Lazy DM resolution ──────────────────────────────────────────────
  app.get("/:clerkId/dm", { preHandler: requireAuthAndAttachUser }, async (req, reply) => {
    try {
      const userId = (req as AuthenticatedRequest).userId;
      const targetClerkId = (req.params as { clerkId: string }).clerkId;
      const dmChatId = await requestsStore.getFriendDm(userId, targetClerkId);
      if (!dmChatId) {
        return reply.code(404).send({ error: "Not friends with this user" });
      }
      return { dmChatId };
    } catch (err) {
      req.log.error(err);
      return reply.code(500).send({ error: "Failed to resolve DM" });
    }
  });

  // ────────────────────────────────────────────────
  // 2. POST /friends → Send friend request
  // Body: { targetClerkId: string, message?: string }
  // ────────────────────────────────────────────────
  app.post<{ Body: { targetClerkId: string; message?: string } }>(
    "/",
    { preHandler: requireAuthAndAttachUser },
    async (
      req: FastifyRequest<{
        Body: { targetClerkId: string; message?: string };
      }>,
      reply,
    ) => {
      const { targetClerkId, message } = req.body;

      if (!targetClerkId) {
        return reply.code(400).send({ error: "targetClerkId is required" });
      }

      // Spec §14: max 10 friend requests per hour per user.
      const limit = await checkActionLimit("friend-request", req.userId!);
      if (!limit.allowed) {
        reply.header("Retry-After", limit.retryAfterSeconds);
        return reply.code(429).send({ error: limitMessage("friend-request") });
      }

      // Spec §14: blocks gate friend requests. Target-blocked-sender gets a
      // generic rejection (no leak); sender-blocked-target gets plain copy.
      if (await usersStore.isBlocked(req.userId!, targetClerkId)) {
        return reply.code(400).send({ error: "You blocked this user. Unblock them first." });
      }
      if (await usersStore.isBlocked(targetClerkId, req.userId!)) {
        return reply.code(403).send({ error: "Cannot send request" });
      }

      try {
        const result = await requestsStore.sendFriendRequest(req.userId!, targetClerkId, message);
        // Live-notify the recipient so their requests list updates.
        const senderRef = await toUserRef(req.userId!);
        app.broadcastToUser(targetClerkId, {
          type: "friend-request",
          requestId: result.requestId,
          from: senderRef,
        });
        // FCM push for the app-closed/background case (silent no-op without
        // Firebase config or a registered device token).
        void sendFriendRequestPush(targetClerkId, {
          requestId: result.requestId,
          senderClerkId: req.userId!,
          senderName: senderRef.username,
        });
        return reply.status(201).send(result);
      } catch (err) {
        const mapped = requestErrorHttp(err, reply);
        if (mapped) return mapped;
        req.log.error(err);
        return reply.code(500).send({ error: "Failed to send request" });
      }
    },
  );

  // ────────────────────────────────────────────────
  // 3. GET /friends/requests → Pending incoming + outgoing requests
  // ────────────────────────────────────────────────
  app.get(
    "/requests",
    { preHandler: requireAuthAndAttachUser },
    async (req: FastifyRequest, reply) => {
      try {
        return await requestsStore.getFriendRequests(req.userId!);
      } catch (err) {
        req.log.error(err);
        return reply.code(500).send({ error: "Failed to fetch requests" });
      }
    },
  );

  // ────────────────────────────────────────────────
  // 4. PUT /friends/requests/:requestId/accept
  // ────────────────────────────────────────────────
  app.put<{ Params: { requestId: string } }>(
    "/requests/:requestId/accept",
    { preHandler: requireAuthAndAttachUser },
    async (req: FastifyRequest<{ Params: { requestId: string } }>, reply) => {
      const { requestId } = req.params;

      try {
        const result = await requestsStore.acceptFriendRequest(requestId, req.userId!);
        // Live-notify the original sender that their request was accepted.
        app.broadcastToUser(result.from, {
          type: "friend-request-accepted",
          requestId,
          from: await toUserRef(req.userId!),
        });
        // Mirror of the unfriend lock: push the policy reset to BOTH open
        // DM rooms so a locked input unlocks instantly (without this, the
        // room keeps its stale `canSendMessages: "admins"` until reopened).
        const acceptorId = req.userId!;
        const unlockUpdate = {
          type: "room-update" as const,
          chatId: result.dmChatId,
          updates: { canSendMessages: "everyone" as const },
        };
        app.broadcastToUser(result.from, unlockUpdate);
        app.broadcastToUser(acceptorId, unlockUpdate);
        return { success: true, message: "Friend request accepted" };
      } catch (err) {
        const mapped = requestErrorHttp(err, reply);
        if (mapped) return mapped;
        req.log.error(err);
        return reply.code(500).send({ error: "Failed to accept request" });
      }
    },
  );

  // ────────────────────────────────────────────────
  // 5. PUT /friends/requests/:requestId/decline
  // ────────────────────────────────────────────────
  app.put<{ Params: { requestId: string } }>(
    "/requests/:requestId/decline",
    { preHandler: requireAuthAndAttachUser },
    async (req: FastifyRequest<{ Params: { requestId: string } }>, reply) => {
      const { requestId } = req.params;

      try {
        const result = await requestsStore.declineFriendRequest(requestId, req.userId!);
        // Live-update the original sender: their outgoing tile disappears.
        app.broadcastToUser(result.from, {
          type: "friend-request-declined",
          requestId,
          from: await toUserRef(req.userId!),
        });
        return { success: true, message: "Friend request declined" };
      } catch (err) {
        const mapped = requestErrorHttp(err, reply);
        if (mapped) return mapped;
        req.log.error(err);
        return reply.code(500).send({ error: "Failed to decline request" });
      }
    },
  );

  // ────────────────────────────────────────────────
  // 6. DELETE /friends/requests/:requestId → Cancel own outgoing request
  // ────────────────────────────────────────────────
  app.delete<{ Params: { requestId: string } }>(
    "/requests/:requestId",
    { preHandler: requireAuthAndAttachUser },
    async (req: FastifyRequest<{ Params: { requestId: string } }>, reply) => {
      const { requestId } = req.params;
      app.log.info("Cancel requestId:" + requestId);
      try {
        const result = await requestsStore.cancelFriendRequest(requestId, req.userId!);
        // Live-update the recipient: their incoming tile disappears.
        app.broadcastToUser(result.to, {
          type: "friend-request-cancelled",
          requestId,
          from: await toUserRef(req.userId!),
        });
        return { success: true, message: "Friend request cancelled" };
      } catch (err) {
        const mapped = requestErrorHttp(err, reply);
        if (mapped) return mapped;
        req.log.error(err);
        return reply.code(500).send({ error: "Failed to cancel request" });
      }
    },
  );

  app.delete<{ Params: { friendClerkId: string } }>(
    "/:friendClerkId",
    { preHandler: requireAuthAndAttachUser },
    async (req: FastifyRequest<{ Params: { friendClerkId: string } }>, reply) => {
      const { friendClerkId } = req.params;
      try {
        const result = await requestsStore.removeFriend(req.userId!, friendClerkId);

        // Live-update the removed user's friends list.
        app.broadcastToUser(friendClerkId, {
          type: "friend-removed",
          clerkId: req.userId!,
          username: result.systemMessage?.author?.username ?? "",
        });

        // Lock the DM for both users (read-only) so open rooms react live.
        const roomUpdate = {
          type: "room-update" as const,
          chatId: result.dmChatId,
          updates: { canSendMessages: "admins" as const },
        };
        app.broadcastToUser(req.userId!, roomUpdate);
        app.broadcastToUser(friendClerkId, roomUpdate);

        // Post + broadcast the system row so both sides understand why the
        // chat went read-only; bumpLastMessage already updated the chat doc,
        // so also push the new chat-list preview to both.
        if (result.systemMessage) {
          broadcastSystemMessage(app, result.dmChatId, result.systemMessage);
          const chat = await chatsStore.getChatById(result.dmChatId);
          if (chat) {
            for (const participant of chat.participants) {
              const [unreadCount, mentionedCount] = await Promise.all([
                chatsStore.getUnreadCountForUser(result.dmChatId, participant.user.userId),
                chatsStore.getUnreadMentionedCountForUser(result.dmChatId, participant.user.userId),
              ]);
              app.broadcastToUser(participant.user.userId, {
                type: "new-message",
                chatId: result.dmChatId,
                lastMessage: {
                  content: result.systemMessage.content,
                  contentType: "system",
                  mediaUrl: null,
                  author: {
                    _id: result.systemMessage.author?._id ?? "",
                    username: result.systemMessage.author?.username ?? "",
                  },
                  createdAt: new Date(result.systemMessage.createdAt).getTime(),
                },
                unreadCount,
                mentionedCount,
              });
            }
          }
        }

        return { success: true, message: "Friend removed successfully" };
      } catch (err) {
        req.log.error(err);
        return reply.code(500).send({ error: "Failed to remove friend" });
      }
    },
  );

  app.get(
    "/search",
    {
      preHandler: requireAuthAndAttachUser,
    },
    async (request, reply) => {
      try {
        const { q, limit = 5 } = request.query as {
          q?: string;
          limit?: string;
        };

        if (!q || typeof q !== "string" || q.trim().length < 2) {
          return reply.send([]); // empty result if query too short
        }

        const searchTerm = q.trim();
        const me = await usersStore.getUserByClerkId((request as any).userId);
        if (!me) {
          return reply.code(404).send({ error: "User not found" });
        }

        // Search friends by username prefix (case-insensitive; CouchDB has
        // no substring search). Filter out blocked users (either direction)
        // so no profile leaks via search rows.
        const found = await usersStore.searchUsers(searchTerm, Number(limit) || 5);
        const friends: typeof found = [];
        for (const u of found) {
          if (!me.friends.includes(u.userId)) continue;
          if (await usersStore.isBlocked(me.userId, u.userId)) continue;
          if (await usersStore.isBlocked(u.userId, me.userId)) continue;
          friends.push(u);
        }

        // Format for frontend (safe, no sensitive data)
        const results = friends.map((u) => ({
          userId: u.userId,
          name: u.username || "User",
          username: u.username,
          imageUrl: u.profileImageUrl || null,
          friendRequestStatus: "friends",
          friendRequestId: null,
          _id: u._id,
        }));

        return results;
      } catch (err) {
        console.error("User search error:", err);
        return reply.code(500).send({ error: "Failed to search users" });
      }
    },
  );
}
