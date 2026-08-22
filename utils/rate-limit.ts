// Per-action abuse caps (chat-system-spec.md §14 "Rate Limiting"). The
// global @fastify/rate-limit band (100 req/min) protects the server from
// flooding; these protect *other users* from spam — a user could otherwise
// spend their whole global budget on unlimited friend requests / invites /
// join requests aimed at specific people.
//
// Fixed-window counters keyed `userId + action`, stored via cache.incrWindow
// (Redis when available, in-process memory otherwise — see db/cache.ts).
import { incrWindow } from "../db/cache.js";

/** Action → cap within its rolling-fixed window. Spec §14 defaults. */
export const ACTION_LIMITS = {
  /** Friend requests sent (POST /user/friends). */
  "friend-request": { max: 10, windowMs: 60 * 60 * 1000 },
  /** Room invites issued (POST /chats/:chatId/invite). */
  invite: { max: 20, windowMs: 60 * 60 * 1000 },
  /** Join requests filed (POST /chats/:chatId/join-request). */
  "join-request": { max: 5, windowMs: 60 * 60 * 1000 },
  /** Chat messages sent (REST POST + WS text frames). */
  message: { max: 30, windowMs: 60 * 1000 },
} as const satisfies Record<string, { max: number; windowMs: number }>;

export type RateLimitAction = keyof typeof ACTION_LIMITS;

export interface LimitVerdict {
  allowed: boolean;
  /** Seconds until the window resets (for the Retry-After header). */
  retryAfterSeconds: number;
}

/**
 * Records one hit for [action] by [userId] and reports whether it's over
 * the action's cap. Never throws — an infrastructure failure must not take
 * down the endpoint; incrWindow's memory fallback keeps counting.
 */
export async function checkActionLimit(
  action: RateLimitAction,
  userId: string,
): Promise<LimitVerdict> {
  const { max, windowMs } = ACTION_LIMITS[action];
  const key = `chat:v1:ratelimit:${action}:${userId}`;
  const { count, resetInMs } = await incrWindow(key, windowMs);
  return {
    allowed: count <= max,
    retryAfterSeconds: Math.max(1, Math.ceil(resetInMs / 1000)),
  };
}

export function limitMessage(action: RateLimitAction): string {
  switch (action) {
    case "friend-request":
      return "Too many friend requests. Try again later.";
    case "invite":
      return "Too many invites. Try again later.";
    case "join-request":
      return "Too many join requests. Try again later.";
    case "message":
      return "You are sending messages too quickly. Slow down and try again shortly.";
  }
}
