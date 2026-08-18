// Real-time broadcast helpers shared by chat-room (`chatClients`) and
// chat-list (`broadcastToUser`) sockets. Both fan out over their own client
// registry; only the serialization + send-to-open loop is shared.
import { WebSocket } from "ws";
import type { BroadcastMessage } from "../plugins/websocket.js";

export const chatClients = new Map<string, Set<WebSocket>>();

/** Sends `json` to every open socket in `clients`. */
export function sendToOpenClients(clients: Set<WebSocket>, json: string) {
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(json);
    }
  }
}

export function broadcastToChat(chatId: string, payload: BroadcastMessage) {
  const clients = chatClients.get(chatId);
  if (!clients) return;

  sendToOpenClients(clients, JSON.stringify(payload));
}