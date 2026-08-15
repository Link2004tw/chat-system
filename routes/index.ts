import type { FastifyPluginAsync } from "fastify";
import authRoutes from "./auth/me.route.js";
import chatRoutes from "./chats/chats.route.js";
import userRoutes from "./user/user.routes.js";
import { uploadRoutes } from "./upload.js";

const routes: FastifyPluginAsync = async (fastify, _opts): Promise<void> => {
  fastify.register(authRoutes, { prefix: "/auth" });

  fastify.get("/", async function (_request, _reply) {
    return { root: true };
  });

  fastify.register(chatRoutes, { prefix: "/chats" });
  fastify.register(userRoutes, { prefix: "/user" });
  fastify.register(uploadRoutes);
};

export default routes;
