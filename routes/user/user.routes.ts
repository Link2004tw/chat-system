import type { FastifyInstance, FastifyRequest } from "fastify";
import friendRoutes from "./friends.route.js";
import { clerkClient, getAuth } from "@clerk/fastify";
import { chatsStore } from "../../db/chats.store.js";
import { requestsStore } from "../../db/requests.store.js";
import { usersStore } from "../../db/users.store.js";
import { getOrCreateUserById } from "../../services/user.service.js";
import { isValidImageUrl } from "../../utils/image-url.js";

type AuthenticatedRequest = FastifyRequest & {
  userId: string; // we'll get it from clerk in preHandler
};

/** The caller's own user doc, created on first sight (get-or-create). */
async function getOrCreateMe(clerkId: string) {
  return (await usersStore.getUserByClerkId(clerkId)) ?? getOrCreateUserById(clerkId);
}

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
        const me = await getOrCreateMe((request as any).userId);

        const users: any[] = [];
        for (const user of found) {
          if (user.userId === me.userId) continue; // never return self
          // Skip blocked or blocking users entirely.
          const blocked = await usersStore.isBlocked(me.userId, user.userId);
          if (blocked) continue;
          const iAmBlocked = await usersStore.isBlocked(user.userId, me.userId);
          if (iAmBlocked) continue;
          const result: any = { ...user };
          const weAreFriends = me.friends.includes(user.userId);
          if (weAreFriends) {
            result.friendRequestStatus = "friends";
          } else {
            const between = await requestsStore.getFriendRequestBetween(me.userId, user.userId);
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
  app.post("/push-token", { preHandler: requireAuthAndAttachUser }, async (request, reply) => {
    try {
      const { token } = (request.body ?? {}) as { token?: string };
      if (typeof token !== "string" || !token.trim()) {
        return reply.code(400).send({ error: "token is required" });
      }
      const userId = (request as AuthenticatedRequest).userId;
      await getOrCreateMe(userId);
      await usersStore.registerPushToken(userId, token);
      return { success: true };
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: "Failed to register push token" });
    }
  });

  // POST /user/public-key — register the caller's device public key for the
  // encrypted per-chat dictionary. The private half never leaves the device.
  // With a `deviceId` the key is stored in that device's own slot (so one
  // device registering never stales another's wraps); without it, the legacy
  // single user-level key is updated.
  app.post("/public-key", { preHandler: requireAuthAndAttachUser }, async (request, reply) => {
    try {
      const { encPublicKey, deviceId } = (request.body ?? {}) as {
        encPublicKey?: string;
        deviceId?: string;
      };
      if (typeof encPublicKey !== "string" || !encPublicKey.trim()) {
        return reply.code(400).send({ error: "encPublicKey is required" });
      }
      if (encPublicKey.length > 4096) {
        return reply.code(400).send({ error: "encPublicKey too large" });
      }
      if (deviceId !== undefined && (typeof deviceId !== "string" || !deviceId.trim())) {
        return reply.code(400).send({ error: "Invalid deviceId" });
      }
      const userId = (request as AuthenticatedRequest).userId;
      await getOrCreateMe(userId);
      const version =
        typeof deviceId === "string"
          ? await usersStore.registerDeviceKey(userId, deviceId, encPublicKey)
          : await usersStore.registerEncPublicKey(userId, encPublicKey);
      return {
        success: true,
        version,
        ...(typeof deviceId === "string" ? { deviceId } : {}),
      };
    } catch (err) {
      request.log.error(err);
      const message = err instanceof Error && err.message === "Invalid deviceId"
        ? err.message
        : "Failed to register public key";
      return reply.code(message === "Invalid deviceId" ? 400 : 500).send({ error: message });
    }
  });

  // GET /user/public-key — read the caller's registered device keys (peers
  // wrap the shared chat key for each of them). `devices` carries every
  // registered slot; the flat fields mirror the legacy single key for older
  // clients.
  app.get("/public-key", { preHandler: requireAuthAndAttachUser }, async (request, reply) => {
    try {
      const userId = (request as AuthenticatedRequest).userId;
      const me = await getOrCreateMe(userId);
      const devices = await usersStore.getUserDevices(userId);
      return {
        encPublicKey: me.encPublicKey || "",
        version: me.encPublicKeyVersion || 0,
        devices,
      };
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: "Failed to read public key" });
    }
  });

  // PATCH /user/profile — update the caller's own profile.
  // A username change claims the new name in CouchDB (uniqueness enforced
  // there) and is mirrored to Clerk so future JWTs carry it. Display name
  // (firstName) lives in Clerk only (CouchDB has no such field).
  app.patch("/profile", { preHandler: requireAuthAndAttachUser }, async (request, reply) => {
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
        // M5: only store http(s) URLs ("" clears the avatar). Junk or hostile
        // schemes would otherwise be persisted and served to other clients.
        if (!isValidImageUrl(body.profileImageUrl)) {
          return reply.code(400).send({
            error: "profileImageUrl must be an empty string or an http(s) URL",
          });
        }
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
  });

  // ── Blocking (spec §14) ──────────────────────────────────────────────

  /** GET /user/blocked → minimal profiles of everyone the caller blocked. */
  app.get("/blocked", { preHandler: requireAuthAndAttachUser }, async (req, reply) => {
    try {
      const userId = (req as AuthenticatedRequest).userId;
      const ids = await usersStore.getBlockedIds(userId);
      const users = await Promise.all(
        ids.map(async (id) => {
          const u = await usersStore.getUserByClerkId(id);
          return u ? { clerkId: u.userId, username: u.username, imageUrl: u.profileImageUrl || null } : null;
        }),
      );
      return reply.send(users.filter(Boolean));
    } catch (err) {
      req.log.error(err);
      return reply.code(500).send({ error: "Failed to list blocked users" });
    }
  });

  /** PUT /user/blocked/:clerkId → block a user (idempotent). */
  app.put("/blocked/:clerkId", { preHandler: requireAuthAndAttachUser }, async (req, reply) => {
    try {
      const userId = (req as AuthenticatedRequest).userId;
      const targetClerkId = (req.params as { clerkId: string }).clerkId;
      if (targetClerkId === userId) {
        return reply.code(400).send({ error: "You cannot block yourself" });
      }
      const target = await usersStore.getUserByClerkId(targetClerkId);
      if (!target) {
        return reply.code(404).send({ error: "User not found" });
      }
      await usersStore.blockUser(userId, targetClerkId);

      // Blocks silence an existing DM immediately: flip it read-only for
      // both sides (same mechanism as an unfriend lock) so open rooms react
      // live. No DM doc → nothing to silence; dm-start already gates blocks.
      const dm = await chatsStore.findDM(userId, targetClerkId);
      if (dm && dm.canSendMessages !== "admins") {
        await chatsStore.updateChatSendPolicy(dm._id, "admins");
        const roomUpdate = {
          type: "room-update" as const,
          chatId: dm._id,
          updates: { canSendMessages: "admins" as const },
        };
        app.broadcastToUser(userId, roomUpdate);
        app.broadcastToUser(targetClerkId, roomUpdate);
      }
      return reply.send({ success: true });
    } catch (err) {
      req.log.error(err);
      return reply.code(500).send({ error: "Failed to block user" });
    }
  });

  /** DELETE /user/blocked/:clerkId → unblock a user (idempotent). */
  app.delete("/blocked/:clerkId", { preHandler: requireAuthAndAttachUser }, async (req, reply) => {
    try {
      const userId = (req as AuthenticatedRequest).userId;
      const targetClerkId = (req.params as { clerkId: string }).clerkId;
      await usersStore.unblockUser(userId, targetClerkId);

      // If they are still friends both ways, reopen the DM that blocking had
      // silenced (mirror of acceptFriendRequest's policy reset). A DM that
      // was locked by an unfriend stays locked — friends check guards that.
      const dm = await chatsStore.findDM(userId, targetClerkId);
      const stillFriends =
        (await usersStore.isFriend(userId, targetClerkId)) &&
        (await usersStore.isFriend(targetClerkId, userId));
      if (dm && stillFriends && dm.canSendMessages === "admins") {
        await chatsStore.updateChatSendPolicy(dm._id, "everyone");
        const roomUpdate = {
          type: "room-update" as const,
          chatId: dm._id,
          updates: { canSendMessages: "everyone" as const },
        };
        app.broadcastToUser(userId, roomUpdate);
        app.broadcastToUser(targetClerkId, roomUpdate);
      }
      return reply.send({ success: true });
    } catch (err) {
      req.log.error(err);
      return reply.code(500).send({ error: "Failed to unblock user" });
    }
  });

  app.get("/:clerkId", { preHandler: requireAuthAndAttachUser }, async (req, reply) => {
    try {
      const userId = (req as AuthenticatedRequest).userId;
      const targetClerkId = (req.params as { clerkId: string }).clerkId;

      const me = await getOrCreateMe(userId);

      const targetUser = await usersStore.getUserByClerkId(targetClerkId);
      if (!targetUser) {
        console.log("User not found for clerkId:", targetClerkId);
        return reply.code(404).send({ error: "User not found" });
      }

      // Spec §14: a blocked user cannot see the blocker's profile. Same 404
      // as a missing user, so being blocked is indistinguishable.
      if (await usersStore.isBlocked(targetClerkId, userId)) {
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
        const between = await requestsStore.getFriendRequestBetween(me.userId, targetClerkId);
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
      const sharedRoomsCount = await chatsStore.getSharedRoomCount(me.userId, targetClerkId);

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
  });
  app.register(friendRoutes, { prefix: "/friends" });
}
