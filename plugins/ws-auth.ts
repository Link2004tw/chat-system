// Shared WS auth: verifies the Clerk JWT carried in the `Sec-WebSocket-Protocol`
// header and stamps `request.clerkUserId`. Used by `/ws/chat` and
// `/ws/chat-list` preValidation.
//
// The client offers `chat, <jwt>` as its subprotocol list (the first entry is
// the real subprotocol, echoed back in the 101 handshake; the JWT is last and
// never echoed). Tokens are deliberately NOT accepted from the URL query —
// they leak into access logs, proxies and browser history.
import type { FastifyInstance } from "fastify";
import { verifyToken } from "@clerk/fastify";

/**
 * Extracts the JWT from `Sec-WebSocket-Protocol`.
 * Expected format: `chat, <jwt>` (comma-separated list, JWT last). A lone
 * token (single protocol entry) is also accepted for compatibility.
 */
function extractWsToken(request: any): string | undefined {
  const raw = request.headers["sec-websocket-protocol"];
  if (typeof raw !== "string" || raw.trim() === "") return undefined;

  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length === 0) return undefined;
  if (parts.length === 1) return parts[0];
  // Multi-protocol offer: the last entry carries the token.
  return parts[parts.length - 1];
}

/** preValidation hook factory for WebSocket routes. Throws 401 on failure. */
export function clerkWsAuth(fastify: FastifyInstance) {
  return async function (request: any) {
    try {
      const token = extractWsToken(request);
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