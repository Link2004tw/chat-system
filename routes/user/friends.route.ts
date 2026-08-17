import type { FastifyInstance, FastifyRequest } from "fastify";
import { getAuth } from "@clerk/fastify";
import { requestsStore } from "../../db/requests.store.js";
import { RequestError } from "../../db/requests.store.js";
import { usersStore } from "../../db/users.store.js";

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

  app.get(
    "/count",
    { preHandler: requireAuthAndAttachUser },
    async (req, reply) => {
      try {
        const userId = (req as AuthenticatedRequest).userId;
        const friendCount = await requestsStore.getFriendCount(userId);
        return { friendCount: friendCount || 0 };
      } catch (err) {
        req.log.error(err);
        return reply.code(500).send({ error: "Failed to fetch friend count" });
      }
    },
  );

  // friend profile by clerkId
  app.get(
    "/:clerkId",
    { preHandler: requireAuthAndAttachUser },
    async (req, reply) => {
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
        return reply
          .code(500)
          .send({ error: "Failed to fetch friend profile" });
      }
    },
  );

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

      try {
        const result = await requestsStore.sendFriendRequest(
          req.userId!,
          targetClerkId,
          message,
        );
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
        await requestsStore.acceptFriendRequest(requestId, req.userId!);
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
        await requestsStore.declineFriendRequest(requestId, req.userId!);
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
      console.log("=========================================");
      app.log.info("Cancel requestId:" + requestId);
      try {
        await requestsStore.cancelFriendRequest(requestId, req.userId!);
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
    async (
      req: FastifyRequest<{ Params: { friendClerkId: string } }>,
      reply,
    ) => {
      const { friendClerkId } = req.params;
      try {
        await requestsStore.removeFriend(req.userId!, friendClerkId);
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
        // no substring search).
        const found = await usersStore.searchUsers(searchTerm, Number(limit) || 5);
        const friends = found.filter((u) => me.friends.includes(u.userId));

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
