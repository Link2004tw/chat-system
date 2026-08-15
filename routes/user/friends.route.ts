import type { FastifyInstance, FastifyRequest } from "fastify";
import { User } from "../../schema/user.schema.js";
import { getAuth } from "@clerk/fastify";
import {
  FriendRequest,
  FriendRequestStatus,
} from "../../schema/friendRequest.schema.js";
import { ChatService } from "../../services/chat.service.js";

type AuthenticatedRequest = FastifyRequest & {
  userId: string; // we'll get it from clerk in preHandler
};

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

      const user = await User.findOne({ userId })
        .populate("friends", "userId username firstName profileImageUrl")
        .select("friends")
        .lean();

      if (!user) {
        return reply.code(404).send({ error: "User not found" });
      }

      const friends = user.friends as any[];

      if (!friends.length) {
        return [];
      }

      const chatService = new ChatService();

      // 1️⃣ collect friend userIds
      const friendIds = friends.map((f) => f._id.toString());
      //console.log("Friend IDs:", friendIds);
      // 2️⃣ batch create/get DM chat IDs
      const dmChatIds = await chatService.getOrCreateDMs(
        user._id.toString(),
        friendIds,
      );

      // 3️⃣ attach dmChatId to each friend
      const result = friends.map((friend, index) => ({
        ...friend,
        dmChatId: dmChatIds[index],
      }));

      return result;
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
        const user = await User.findOne({ userId: userId })
          .select("friends")
          .lean();
        if (!user) {
          return reply.code(404).send({ error: "User not found" });
        }
        return { friendCount: user.friends.length || 0 };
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

        const user = await User.findOne({ userId: userId })
          .select("friends")
          .lean();
        if (!user) {
          console.log("User not found for clerkId:", userId);
          return reply.code(404).send({ error: "User not found" });
        }
        const friend = await User.findOne({ userId: targetClerkId })
          .populate("friends", "userId username firstName profileImageUrl")
          .lean();
        if (!friend) {
          console.log("Friend not found for clerkId:", targetClerkId);
          return reply.code(404).send({ error: "Friend not found" });
        }
        const isFriend = user.friends.some((f) => f.equals(friend._id));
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

      if (targetClerkId === req.userId!) {
        return reply
          .code(400)
          .send({ error: "Cannot send request to yourself" });
      }

      const [sender, receiver] = await Promise.all([
        User.findOne({ userId: req.userId! }),
        User.findOne({ userId: targetClerkId }),
      ]);

      if (!sender || !receiver) {
        return reply.code(404).send({ error: "User not found" });
      }

      if (sender.friends.includes(receiver._id)) {
        return reply.code(400).send({ error: "Already friends" });
      }

      const existing = await FriendRequest.findOne({
        $or: [
          { from: sender._id, to: receiver._id },
          { from: receiver._id, to: sender._id }, // prevent reverse too
        ],
        status: FriendRequestStatus.PENDING,
      });

      if (existing) {
        return reply.code(409).send({ error: "Friend request already exists" });
      }

      const requestData: any = {
        from: sender._id,
        to: receiver._id,
      };
      if (message?.trim()) {
        requestData.message = message.trim();
      }
      const requestDoc = await FriendRequest.create(requestData);

      return reply.status(201).send({
        success: true,
        requestId: requestDoc._id.toString(),
      });
    },
  );

  // ────────────────────────────────────────────────
  // 3. GET /friends/requests → Pending incoming requests
  // ────────────────────────────────────────────────
  app.get(
    "/requests",
    { preHandler: requireAuthAndAttachUser },
    async (req: FastifyRequest, reply) => {
      try {
        const user = await User.findOne({ userId: req.userId! });
        if (!user) return reply.code(404).send({ error: "User not found" });

        const ingoingRequests = await FriendRequest.find({
          to: user._id,
          status: FriendRequestStatus.PENDING,
        })
          .populate("from", "userId username firstName profileImageUrl")
          .sort({ createdAt: -1 })
          .lean();
        const outgoingRequests = await FriendRequest.find({
          from: user._id,
          status: FriendRequestStatus.PENDING,
        })
          .populate("to", "userId username firstName profileImageUrl")
          .sort({ createdAt: -1 })
          .lean();
        return { ingoingRequests, outgoingRequests };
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
        const user = await User.findOne({ userId: req.userId! });
        if (!user) return reply.code(404).send({ error: "User not found" });

        const friendRequest = await FriendRequest.findById(requestId);
        if (!friendRequest)
          return reply.code(404).send({ error: "Request not found" });

        if (!friendRequest.to.equals(user._id)) {
          return reply
            .code(403)
            .send({ error: "Not authorized to accept this request" });
        }

        if (friendRequest.status !== FriendRequestStatus.PENDING) {
          return reply.code(400).send({ error: "Request already processed" });
        }

        const sender = await User.findById(friendRequest.from);
        if (!sender) return reply.code(404).send({ error: "Sender not found" });

        // Mutual friendship
        if (!user.friends.includes(sender._id)) {
          user.friends.push(sender._id);
          await user.save();
        }
        if (!sender.friends.includes(user._id)) {
          sender.friends.push(user._id);
          await sender.save();
        }

        friendRequest.status = FriendRequestStatus.ACCEPTED;
        friendRequest.respondedAt = new Date();
        await friendRequest.save();

        return { success: true, message: "Friend request accepted" };
      } catch (err) {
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
        const user = await User.findOne({ userId: req.userId! });
        if (!user) return reply.code(404).send({ error: "User not found" });

        const friendRequest = await FriendRequest.findById(requestId);
        if (!friendRequest)
          return reply.code(404).send({ error: "Request not found" });

        if (!friendRequest.to.equals(user._id)) {
          return reply
            .code(403)
            .send({ error: "Not authorized to decline this request" });
        }

        if (friendRequest.status !== FriendRequestStatus.PENDING) {
          return reply.code(400).send({ error: "Request already processed" });
        }

        friendRequest.status = FriendRequestStatus.DECLINED;
        friendRequest.respondedAt = new Date();
        await friendRequest.save();

        return { success: true, message: "Friend request declined" };
      } catch (err) {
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
        const user = await User.findOne({ userId: req.userId! });
        if (!user) return reply.code(404).send({ error: "User not found!!!" });

        const friendRequest = await FriendRequest.findById(requestId);
        if (!friendRequest)
          return reply.code(404).send({ error: "Request not found" });

        if (!friendRequest.from.equals(user._id)) {
          return reply
            .code(403)
            .send({ error: "You can only cancel your own requests" });
        }

        if (friendRequest.status !== FriendRequestStatus.PENDING) {
          return reply
            .code(400)
            .send({ error: "Request already processed — cannot cancel" });
        }

        await friendRequest.deleteOne();

        return { success: true, message: "Friend request cancelled" };
      } catch (err) {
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
        const user = await User.findOne({ userId: req.userId! });
        const friend = await User.findOne({ userId: friendClerkId });
        if (!user || !friend) {
          return reply.code(404).send({ error: "User not found" });
        }
        user.friends = user.friends.filter((f) => !f.equals(friend._id));
        friend.friends = friend.friends.filter((f) => !f.equals(user._id));
        await Promise.all([user.save(), friend.save()]);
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
        const me = await User.findOne({ userId: (request as any).userId });
        if (!me) {
          return reply.code(404).send({ error: "User not found" });
        }
        // Search by username OR firstName (case-insensitive, partial match)
        const users = await User.find({
          $or: [{ username: { $regex: searchTerm, $options: "i" } }],
          _id: { $in: me.friends },
        })
          .select("userId username profileImageUrl") // only needed fields
          .limit(Number(limit) || 5)
          .lean(); // faster, plain objects
        //console.log(users);
        // Format for frontend (safe, no sensitive data)
        const results = users.map((u: any) => ({
          userId: u.userId,
          name: u.firstName || u.username || "User",
          username: u.username,
          imageUrl: u.profileImageUrl || null,
          friendRequestStatus: u.friendRequestStatus,
          friendRequestId: u.friendRequestId || null,
          _id: u._id.toString(),
        }));

        return results;
      } catch (err) {
        console.error("User search error:", err);
        return reply.code(500).send({ error: "Failed to search users" });
      }
    },
  );
}
