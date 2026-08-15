// // src/routes/auth/me.route.ts
// import type { FastifyPluginAsync } from 'fastify';
// import { getOrCreateUser } from '../../services/user.service.js';

// const meRoute: FastifyPluginAsync = async (fastify) => {
//     fastify.get('/me', {
//         preHandler: fastify.requireAuth, // Our auth hook from clerk plugin
//     }, async (request) => {
//         const { userId } = fastify.getAuth(request);

//         // Sync/create local user
//         const localUser = await getOrCreateUser(fastify, userId);

//         return {
//             id: localUser._id,
//             clerkId: localUser.clerkId,
//             email: localUser.email,
//             username: localUser.username,
//             profileImageUrl: localUser.profileImageUrl,
//         };
//     });
// };

// export default meRoute;

// src/routes/auth/me.route.ts
import type { FastifyPluginAsync } from "fastify";
import { getAuth } from "@clerk/fastify"; // Import directly
import { getOrCreateUser } from "../../services/user.service.js";

const meRoute: FastifyPluginAsync = async (fastify) => {
  fastify.get(
    "/me",
    {
      preHandler: fastify.requireAuth,
    },
    async (request, reply) => {
      try {
        // Use getAuth directly with the request
        const auth = getAuth(request);
        console.log("auth", auth);
        // This shouldn't happen since requireAuth checks this,
        // but good to be defensive
        if (!auth.userId) {
          return reply.code(401).send({
            error: "Unauthorized",
          });
        }

        // Sync/create local user
        const localUser = await getOrCreateUser(fastify, request.auth);

        if (!localUser) {
          return reply.code(500).send({
            error: "Failed to create or retrieve user",
          });
        }

        return {
          id: localUser._id,
          email: localUser.email,
          username: localUser.username,
          profileImageUrl: localUser.profileImageUrl,
        };
      } catch (error) {
        fastify.log.error(error);
        return reply.code(500).send({
          error: "Internal server error",
        });
      }
    }
  );
};

export default meRoute;
