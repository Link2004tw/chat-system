// Real-time infrastructure owned by the server root: the chat-list WS client
// registry (`userListClients`) and the `broadcastToUser` helper that pushes a
// payload to every open socket of a user (used by routes + WS plugins).
// `fp` shares the root scope so `fastify.broadcastToUser` is visible to routes
// registered after this plugin.

import fp from "fastify-plugin";
import { WebSocket } from "ws";
import type { FastifyInstance } from "fastify";

const realtimePlugin = fp(async (fastify: FastifyInstance) => {
  const userListClients = new Map<string, Set<WebSocket>>();

  fastify.decorate("userListClients", userListClients);
  fastify.decorate("broadcastToUser", (userId: string, payload: unknown) => {
    const json = JSON.stringify(payload);
    const clients = userListClients.get(userId);

    if (clients) {
      for (const client of clients) {
        if (client.readyState === WebSocket.OPEN) {
          console.log("Sending WebSocket message to user:", userId, payload);
          client.send(json);
        } else {
          console.log("WebSocket not open for user:", userId);
        }
      }
    }
  });
});

export default realtimePlugin;
