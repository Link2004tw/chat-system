import type { FastifyInstance, FastifyRequest } from "fastify";
import friendRoutes from "./friends.route.js";
import { clerkClient, getAuth } from "@clerk/fastify";
import { chatsStore } from "../../db/chats.store.js";
import { requestsStore } from "../../db/requests.store.js";
import { usersStore } from "../../db/users.store.js";
import { getOrCreateUserById } from "../../services/user.service.js";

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

        // Search by username prefix (case-insensitive; CouchDB has no
        // substring search — the documented downgrade vs Mongo's regex).
        const found = await usersStore.searchUsers(searchTerm, Number(limit) || 5);
        let me = await usersStore.getUserByClerkId((request as any).userId);
        if (!me) {
          me = await getOrCreateUserById((request as any).userId);
        }

        const users: any[] = [];
        for (const user of found) {
          if (user.userId === me.userId) continue; // never return self
          const result: any = { ...user };
          const weAreFriends = me.friends.includes(user.userId);
          if (weAreFriends) {
            result.friendRequestStatus = "friends";
          } else {
            const between = await requestsStore.getFriendRequestBetween(
              me.userId,
              user.userId,
            );
            if (between && between.status === "pending") {
              if (between.from.userId === me.userId) {
                result.friendRequestStatus = "pending";
                result.friendRequestId = between._id;
              } else {
                result.friendRequestStatus = "respond";
                result.friendRequestId = between._id;
              }
            } else {
              result.friendRequestStatus = "none";
            }
          }
          users.push(result);
        }

        // Format for frontend (safe, no sensitive data)
        const results = users.map((u: any) => ({
          clerkId: u.userId,
          name: u.username || "User",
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

  // POST /user/push-token — register (or update) the caller's FCM token.
  // The mobile app sends this after obtaining a token from firebase_messaging.
  app.post(
    "/push-token",
    { preHandler: requireAuthAndAttachUser },
    async (request, reply) => {
      try {
        const { token } = (request.body ?? {}) as { token?: string };
        if (typeof token !== "string" || !token.trim()) {
          return reply.code(400).send({ error: "token is required" });
        }
        const userId = (request as AuthenticatedRequest).userId;
        let me = await usersStore.getUserByClerkId(userId);
        if (!me) {
          me = await getOrCreateUserById(userId);
        }
        await usersStore.registerPushToken(userId, token);
        return { success: true };
      } catch (err) {
        request.log.error(err);
        return reply.code(500).send({ error: "Failed to register push token" });
      }
    },
  );

  // POST /user/public-key — register the caller's device RSA public key for
  // the encrypted per-chat dictionary. The private half never leaves the
  // device. Passing `version` lets the server reject out-of-order writes and
  // lets peers detect stale key wraps.
  app.post(
    "/public-key",
    { preHandler: requireAuthAndAttachUser },
    async (request, reply) => {
      try {
        const { encPublicKey } = (request.body ?? {}) as {
          encPublicKey?: string;
        };
        if (typeof encPublicKey !== "string" || !encPublicKey.trim()) {
          return reply.code(400).send({ error: "encPublicKey is required" });
        }
        if (encPublicKey.length > 4096) {
          return reply.code(400).send({ error: "encPublicKey too large" });
        }
        const userId = (request as AuthenticatedRequest).userId;
        let me = await usersStore.getUserByClerkId(userId);
        if (!me) {
          me = await getOrCreateUserById(userId);
        }
        const version = await usersStore.registerEncPublicKey(userId, encPublicKey);
        return {
          success: true,
          version,
        };
      } catch (err) {
        request.log.error(err);
        return reply
          .code(500)
          .send({ error: "Failed to register public key" });
      }
    },
  );

  // GET /user/public-key — read the caller's registered device public key
  // (used by peers to wrap the shared chat key for you).
  app.get(
    "/public-key",
    { preHandler: requireAuthAndAttachUser },
    async (request, reply) => {
      try {
        const userId = (request as AuthenticatedRequest).userId;
        let me = await usersStore.getUserByClerkId(userId);
        if (!me) {
          me = await getOrCreateUserById(userId);
        }
        return {
          encPublicKey: me.encPublicKey || "",
          version: me.encPublicKeyVersion || 0,
        };
      } catch (err) {
        request.log.error(err);
        return reply.code(500).send({ error: "Failed to read public key" });
      }
    },
  );

  // PATCH /user/profile — update the caller's own profile.
  // A username change claims the new name in CouchDB (uniqueness enforced
  // there) and is mirrored to Clerk so future JWTs carry it. Display name
  // (firstName) lives in Clerk only (CouchDB has no such field).
  app.patch(
    "/profile",
    { preHandler: requireAuthAndAttachUser },
    async (request, reply) => {
      try {
        const userId = (request as AuthenticatedRequest).userId;
        await getOrCreateUserById(userId);
        const body = (request.body ?? {}) as {
          username?: string;
          firstName?: string;
          profileImageUrl?: string;
        };
        const updates: {
          username?: string;
          firstName?: string;
          profileImageUrl?: string;
        } = {};

        if (body.username !== undefined) {
          const username = body.username.trim();
          // Match Clerk's own rule (lowercase letters/numbers/underscores)
          // so the CouchDB claim and the Clerk user never diverge.
          if (!/^[a-z0-9_]{3,30}$/.test(username)) {
            return reply.code(400).send({
              error:
                "Username must be 3-30 characters using lowercase letters, numbers and underscores",
            });
          }
          updates.username = username;
        }
        if (body.firstName !== undefined) {
          updates.firstName = body.firstName.trim();
        }
        if (body.profileImageUrl !== undefined) {
          updates.profileImageUrl = body.profileImageUrl.trim();
        }

        const storeUpdates: { username?: string; profileImageUrl?: string } = {};
        if (updates.username) storeUpdates.username = updates.username;
        if (updates.profileImageUrl !== undefined) {
          storeUpdates.profileImageUrl = updates.profileImageUrl;
        }

        if (storeUpdates.username || storeUpdates.profileImageUrl !== undefined) {
          try {
            await usersStore.updateUserProfile(userId, storeUpdates);
          } catch (err) {
            if (err instanceof Error && err.name === "UsernameTaken") {
              return reply.code(409).send({ error: err.message });
            }
            throw err;
          }
        }

        if (updates.username || updates.firstName !== undefined) {
          try {
            await clerkClient.users.updateUser(userId, updates);
          } catch (err) {
            // Clerk sync is best-effort; the CouchDB claim is authoritative
            // for the chat app.
            request.log.error(err);
          }
        }

        const me = await usersStore.getUserByClerkId(userId);
        if (!me) {
          return reply.code(404).send({ error: "User not found" });
        }
        return {
          clerkId: me.userId,
          username: me.username,
          firstName: updates.firstName,
          imageUrl: me.profileImageUrl || null,
        };
      } catch (err) {
        request.log.error(err);
        return reply.code(500).send({ error: "Failed to update profile" });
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

        let me = await usersStore.getUserByClerkId(userId);
        if (!me) {
          me = await getOrCreateUserById(userId);
        }

        const targetUser = await usersStore.getUserByClerkId(targetClerkId);
        if (!targetUser) {
          console.log("User not found for clerkId:", targetClerkId);
          return reply.code(404).send({ error: "User not found" });
        }

        // Check friendship status
        const isFriend = me.friends.includes(targetClerkId);

        // Check if there's a pending friend request
        let friendRequestStatus = "none";
        let friendRequestId = null;
        let dmId = null;
        if (isFriend) {
          friendRequestStatus = "friends";
          const chatService = app.chatService;
          const dm = await chatService.getOrCreateDM(me.userId, targetClerkId);
          dmId = dm._id;
        } else {
          const between = await requestsStore.getFriendRequestBetween(
            me.userId,
            targetClerkId,
          );
          if (between && between.status === "pending") {
            if (between.from.userId === me.userId) {
              friendRequestStatus = "pending";
              friendRequestId = between._id;
            } else {
              friendRequestStatus = "respond";
              friendRequestId = between._id;
            }
          }
        }
        const sharedRoomsCount = await chatsStore.getSharedRoomCount(
          me.userId,
          targetClerkId,
        );

        //console.log("DM ID:", dmId);
        return {
          clerkId: targetUser.userId,
          username: targetUser.username,
          imageUrl: targetUser.profileImageUrl || null,
          friendRequestStatus,
          friendRequestId,
          sharedRoomsCount,
          dmId: dmId ? dmId.toString() : null,
        };
      } catch (err) {
        req.log.error(err);
        return reply.code(500).send({ error: "Failed to fetch user profile" });
      }
    },
  );
  app.register(friendRoutes, { prefix: "/friends" });
}
