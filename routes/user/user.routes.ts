import type { FastifyInstance, FastifyRequest } from "fastify";
import { User } from "../../schema/user.schema.js";
import friendRoutes from "./friends.route.js";
import { FriendRequest } from "../../schema/friendRequest.schema.js";
import { getAuth } from "@clerk/fastify";
import { Chat } from "../../schema/chat.schema.js";
import { ChatService } from "../../services/chat.service.js";

type AuthenticatedRequest = FastifyRequest & {
  userId: string; // we'll get it from clerk in preHandler
};

export default async function userRoutes(app: FastifyInstance) {
  const requireAuthAndAttachUser = async (req: any, reply: any) => {
    const { userId } = getAuth(req);
    if (!userId) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    req.userId = userId; // attach for convenience
  };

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

        // Search by username OR firstName (case-insensitive, partial match)
        const users = await User.find({
          $or: [
            { username: { $regex: searchTerm, $options: "i" } },
            { firstName: { $regex: searchTerm, $options: "i" } },
          ],
        })
          .select("userId username profileImageUrl") // only needed fields
          .limit(Number(limit) || 5)
          .lean(); // faster, plain objects
        console.log(request.userId);
        const me = await User.findOne({ userId: (request as any).userId });
        console.log(me._id);
        for (const user of users) {
          const weAreFriends = me.friends.includes(user._id);
          if (weAreFriends) {
            (user as any).friendRequestStatus = "friends";
            continue;
          }
          const iSendRequest = await FriendRequest.findOne({
            from: me._id,
            to: user._id,
          });
          if (iSendRequest) {
            (user as any).friendRequestStatus = "pending";
            (user as any).friendRequestId = iSendRequest._id;
            continue;
          }
          const theySendRequest = await FriendRequest.findOne({
            from: user._id,
            to: me._id,
          });
          if (theySendRequest) {
            (user as any).friendRequestStatus = "respond";
            (user as any).friendRequestId = theySendRequest._id;
            continue;
          }
          (user as any).friendRequestStatus = "none";
        }
        //console.log(users);
        // Format for frontend (safe, no sensitive data)
        const results = users.map((u: any) => ({
          clerkId: u.userId,
          name: u.firstName || u.username || "User",
          username: u.username,
          imageUrl: u.profileImageUrl || null,
          friendRequestStatus: u.friendRequestStatus,
          friendRequestId: u.friendRequestId || null,
        }));

        return results;
      } catch (err) {
        console.error("User search error:", err);
        return reply.code(500).send({ error: "Failed to search users" });
      }
    },
  );

  app.get(
    "/:clerkId",
    { preHandler: requireAuthAndAttachUser },
    async (req, reply) => {
      try {
        const userId = (req as AuthenticatedRequest).userId;
        const targetClerkId = (req.params as { clerkId: string }).clerkId;

        const me = await User.findOne({ userId: userId })
          .select("_id friends")
          .lean();
        if (!me) {
          console.log("User not found for clerkId:", userId);
          return reply.code(404).send({ error: "User not found" });
        }

        const targetUser = await User.findOne({ userId: targetClerkId })
          .select("userId username firstName profileImageUrl")
          .lean();
        if (!targetUser) {
          console.log("User not found for clerkId:", targetClerkId);
          return reply.code(404).send({ error: "User not found" });
        }

        // Check friendship status
        const isFriend = me.friends.some((f) => f.equals(targetUser._id));

        // Check if there's a pending friend request
        let friendRequestStatus = "none";
        let friendRequestId = null;
        let dmId = null;
        if (isFriend) {
          friendRequestStatus = "friends";
          const chatService = new ChatService();
          const dm = await chatService.getOrCreateDM(
            me._id.toString(),
            targetUser._id.toString(),
          );
          dmId = dm._id;
        } else {
          const iSendRequest = await FriendRequest.findOne({
            from: me._id,
            to: targetUser._id,
          });
          if (iSendRequest) {
            friendRequestStatus = "pending";
            friendRequestId = iSendRequest._id;
          } else {
            const theySendRequest = await FriendRequest.findOne({
              from: targetUser._id,
              to: me._id,
            });
            if (theySendRequest) {
              friendRequestStatus = "respond";
              friendRequestId = theySendRequest._id;
            }
          }
        }
        let sharedRoomsCount = 0;
        const sharedRooms = await Chat.find({
          participants: { $all: [me._id, targetUser._id] },
        });
        sharedRoomsCount = sharedRooms.length;

        //console.log("DM ID:", dmId);
        return {
          clerkId: targetUser.userId,
          username: targetUser.username,
          imageUrl: targetUser.profileImageUrl || null,
          friendRequestStatus,
          friendRequestId,
          sharedRoomsCount,
          dmId: dmId ? dmId._id : null,
        };
      } catch (err) {
        req.log.error(err);
        return reply.code(500).send({ error: "Failed to fetch user profile" });
      }
    },
  );
  app.register(friendRoutes, { prefix: "/friends" });
}
