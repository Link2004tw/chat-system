import "dotenv/config"; // Load env vars before anything else!
// Updated to use @fastify/swagger for Fastify v5 compatibility
import type { FastifyError } from "fastify";
import fastify from "fastify";
import fastifySwagger from "@fastify/swagger";
import fastifySwaggerUi from "@fastify/swagger-ui";
import fastifySensible from "@fastify/sensible";
import clerkAuthPlugin from "./plugins/clerk.js"; // ← our new plugin
import routes from "./routes/index.js";
import mongoose from "mongoose";
import { ChatService } from "./services/chat.service.js";
import { MessageService } from "./services/message.service.js";
import websocketChatPlugin from "./plugins/websocket.js";
const app = fastify({ logger: true }); //true
await app.register(clerkAuthPlugin);
await app.register(fastifySensible);
import dns from "dns";
import websocket from "@fastify/websocket";

import websocketChatListPlugin from "./plugins/websocketChats-update.js";
dns.setDefaultResultOrder("ipv4first");

app.register(fastifySwagger, {
  openapi: {
    info: {
      title: "Chat Demo API",
      description: "API documentation for Chat Demo backend",
      version: "1.0.0",
    },
  },
});
const userListClients = new Map<string, Set<WebSocket>>();

app.decorate("userListClients", userListClients);
app.decorate("broadcastToUser", (userId: string, payload: any) => {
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

import { broadcastToChat } from "./utils/broadcast.js";
app.decorate("broadcastToChat", broadcastToChat);

await app.register(websocket);

await app.register(websocketChatListPlugin);
await app.register(websocketChatPlugin);
await app.register(import("@fastify/cors"), {
  origin: [
    "http://localhost:3000",
    "https://your-vercel-domain.vercel.app",
    "192.168.1.14:3000",
  ],
  credentials: true,
});
app.register(fastifySwaggerUi, {
  routePrefix: "/docs",
});

app.register(import("@fastify/rate-limit"), {
  max: 100, // 100 requests
  timeWindow: "1 minute",
  keyGenerator: (req: any) => req.auth?.userId || req.ip,
});

const conn = await mongoose.connect(process.env.MONGODB_URI!);

console.log("Connected to DB:", conn.connection.name);
app.decorate("chatService", new ChatService());
app.decorate("messageService", new MessageService());
app.register(routes, { prefix: "/api" });

app.get("/test-auth", async (request, reply) => {
  const { userId } = app.getAuth(request);
  if (!userId) {
    return reply.code(401).send({ message: "Not authenticated" });
  }

  const user = await app.clerk.users.getUser(userId);

  return {
    message: "You are authenticated!",
    userId,
    username: user?.username || "No username",
  };
});
app.get("/", async () => ({ hello: "Fastify with TS!" }));

app.setErrorHandler((error: FastifyError, request, reply) => {
  // Check if it's a Fastify error with a status code
  const statusCode = error.statusCode || 500;

  if (statusCode === 401) {
    reply.code(401).send({ error: "Unauthorized", message: error.message });
  } else {
    request.log.error(error);
    reply.code(statusCode).send({
      error: error.name || "Internal server error",
      message: error.message,
    });
  }
});

app
  .listen({ port: 3001, host: "0.0.0.0" })
  .then(() => console.log("Server on http://localhost:3001"));
