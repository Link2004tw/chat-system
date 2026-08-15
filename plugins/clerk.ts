// src/plugins/clerk.ts
import fp from "fastify-plugin";
import { clerkPlugin, clerkClient, getAuth } from "@clerk/fastify";
import type { FastifyInstance } from "fastify";
import "dotenv/config";

const clerkAuthPlugin = fp(async (fastify: FastifyInstance) => {
  await fastify.register(clerkPlugin);
  fastify.decorate("requireAuth", async (request: any, reply: any) => {
    console.log("Checking authentication...");
    console.log("Request headers:", request);
    console.log("Request headers:", request.headers);
    const auth = getAuth(request);

    if (!auth.userId) {
      return reply.code(401).send({ error: "Unauthorized - Please sign in" });
    }
    //console.log(auth)

    //request.auth = auth;
  });

  fastify.decorate("clerk", clerkClient);
  fastify.decorate("getAuth", getAuth);
  // fastify.decorate("requireAuth", async (request: any, reply: any) => {
  //   console.log("Checking authentication...");

  //   const auth = getAuth(request); // ← this comes from clerkPlugin

  //   if (!auth.userId) {
  //     return reply.code(401).send({ error: "Unauthorized - Please sign in" });
  //   }

  //   // Optional: attach for easy access later
  //   request.userId = auth.userId;
  // });
});

declare module "fastify" {
  interface FastifyInstance {
    requireAuth: (request: any, reply: any) => Promise<void>;
    clerk: typeof import("@clerk/fastify").clerkClient;
    getAuth: typeof import("@clerk/fastify").getAuth;
  }

  interface FastifyRequest {
    auth?: {
      userId: string | null;
      sessionId: string | null;
      actor: any | null;
      orgId: string | null;
      orgRole: string | null;
      orgSlug: string | null;
    };
  }
}

export default clerkAuthPlugin;
