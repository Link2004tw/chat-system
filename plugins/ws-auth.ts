// Shared WS auth: verifies the Clerk `?token=` on WebSocket routes and stamps
// `request.clerkUserId`. Used by `/ws/chat` and `/ws/chat-list` preValidation.
import type { FastifyInstance } from "fastify";
import { verifyToken } from "@clerk/fastify";

/** preValidation hook factory for WebSocket routes. Throws 401 on failure. */
export function clerkWsAuth(fastify: FastifyInstance) {
  return async function (request: any) {
    try {
      const token = request.query.token;
      if (!token) {
        throw new Error("Missing token");
      }

      // Verify with the same key material as the REST path: if
      // CLERK_JWT_KEY (a PEM public key) is set, verify offline against it;
      // otherwise fall back to Clerk's remote JWKS — the historical behavior.
      const response = (await verifyToken(token, {
        secretKey: process.env.CLERK_SECRET_KEY!,
        jwtKey: process.env.CLERK_JWT_KEY || undefined,
      })) as { sub?: string; userId?: string };

      const clerkUserId = response.sub || response.userId;

      if (!clerkUserId) {
        throw new Error("Invalid token: no userId found");
      }

      request.clerkUserId = clerkUserId;
    } catch (err) {
      console.error("WS auth error:", err);
      throw fastify.httpErrors.unauthorized("Unauthorized");
    }
  };
}