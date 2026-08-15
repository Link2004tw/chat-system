// src/utils/broadcast.ts
import { WebSocket } from "ws";
import type { BroadcastMessage } from "../plugins/websocket.js";
import type { IChat } from "../schema/chat.schema.js";
export const chatClients = new Map<string, Set<WebSocket>>();

export function broadcastToChat(chatId: string, payload: BroadcastMessage) {
  const clients = chatClients.get(chatId);
  if (!clients) return;

  const json = JSON.stringify(payload);

  if (clients) {
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(json);
      }
    }
  }
}
