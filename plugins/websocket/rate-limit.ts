// Per-connection guard rails for the WebSocket plugins (`/ws/chat` and
// `/ws/chat-list`): a sliding-window frame counter and a per-user cap on
// concurrent sockets. These sit on top of the HTTP-level rate limiter.
import type { WebSocket } from "ws";

/** Max inbound text frames per socket inside [FRAME_WINDOW_MS]. */
export const MAX_TEXT_FRAMES_PER_WINDOW = 60;
export const FRAME_WINDOW_MS = 10_000;

/** Max concurrent sockets per user across all chat connections. */
export const MAX_SOCKETS_PER_USER = 10;

/**
 * Sliding-window counter for inbound text frames on a single socket.
 * Normal clients stay well under the budget (typing is debounced, reads are
 * ack-based); a flood triggers a 1008 close from the message handler.
 */
export class FrameRateLimiter {
  private frames: number[] = [];

  constructor(
    private readonly maxFrames = MAX_TEXT_FRAMES_PER_WINDOW,
    private readonly windowMs = FRAME_WINDOW_MS,
  ) {}

  /** Returns true when the frame is within budget. */
  allow(): boolean {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    while (this.frames.length > 0 && (this.frames[0] ?? 0) <= cutoff) {
      this.frames.shift();
    }
    if (this.frames.length >= this.maxFrames) return false;
    this.frames.push(now);
    return true;
  }
}

/** Live socket count per user, shared by both WS plugins. */
const userSockets = new Map<string, Set<WebSocket>>();

/**
 * Reserves a slot for a new socket. Returns false (and does NOT add) when
 * the user already holds the cap, so the caller can close the excess socket.
 */
export function tryAcquireSocket(userId: string, socket: WebSocket): boolean {
  let set = userSockets.get(userId);
  if (!set) {
    set = new Set<WebSocket>();
    userSockets.set(userId, set);
  }
  if (set.size >= MAX_SOCKETS_PER_USER) return false;
  set.add(socket);
  return true;
}

/** Releases the socket slot on disconnect. */
export function releaseSocket(userId: string, socket: WebSocket): void {
  const set = userSockets.get(userId);
  if (!set) return;
  set.delete(socket);
  if (set.size === 0) userSockets.delete(userId);
}