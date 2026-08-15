import "dotenv/config"; // Load env vars before anything else!
// Updated to use @fastify/swagger for Fastify v5 compatibility
import type { FastifyError } from "fastify";
import fastify from "fastify";
import fastifySwagger from "@fastify/swagger";
import fastifySwaggerUi from "@fastify/swagger-ui";
import fastifySensible from "@fastify/sensible";
import clerkAuthPlugin from "./plugins/clerk.js"; // ← our new plugin
import clerkRelayPlugin from "./plugins/clerk-relay.js";
import routes from "./routes/index.js";
import { ChatService } from "./services/chat.service.js";
import { MessageService } from "./services/message.service.js";
import { WebSocket } from "ws";
import { firestore, isFirestoreEmulator } from "./db/firestore.js";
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
    // Flutter web's dev server uses a random localhost port.
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
    "https://your-vercel-domain.vercel.app",
    "192.168.1.14:3000",
  ],
  credentials: true,
  // @fastify/cors v11 defaults to GET,HEAD,POST — the app also uses
  // PUT/PATCH/DELETE (dictionary save, profile update, friend remove).
  methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"],
  // Let the web app read the relayed client token (Clerk FAPI returns it in
  // an `authorization` response header, which the SDK's TokenCache consumes).
  exposedHeaders: ["authorization"],
});
await app.register(clerkRelayPlugin);
app.register(fastifySwaggerUi, {
  routePrefix: "/docs",
});

app.register(import("@fastify/rate-limit"), {
  max: 100, // 100 requests
  timeWindow: "1 minute",
  keyGenerator: (req: any) => req.auth?.userId || req.ip,
});

// Data layer: Firestore is the sole datastore now (MongoDB cut over in
// phase 7 — see FIREBASE_MIGRATION.md). Boot requires a usable config:
// `FIRESTORE_EMULATOR_HOST` for local dev, or a Firebase service account
// for production.
try {
  firestore();
  console.log(
    "Firestore:",
    isFirestoreEmulator() ? "emulator (FIRESTORE_EMULATOR_HOST)" : "live project",
  );
} catch (err) {
  console.error(
    "Firestore not configured:",
    err instanceof Error ? err.message : err,
    "\nSet FIRESTORE_EMULATOR_HOST (local dev) or FIREBASE_SERVICE_ACCOUNT (prod).",
  );
  process.exit(1);
}
app.decorate("chatService", new ChatService());
app.decorate("messageService", new MessageService());
await app.register(import("@fastify/multipart"), {
  limits: {
    fileSize: 10 * 1024 * 1024,
  },
});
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

// Log every error response so failures are visible in the server output,
// no matter how the error was produced (uncaught exceptions, route-caught
// RequestError mappings, auth failures, upstream relay errors, 404s…).
app.addHook("onSend", async (request, reply, payload) => {
  const status = reply.statusCode;
  if (status >= 400) {
    const log: Record<string, unknown> = {
      statusCode: status,
      method: request.method,
      url: request.url,
    };
    const userId = (request as { auth?: { userId?: string } }).auth?.userId;
    if (userId) log.userId = userId;
    if (payload !== undefined) log.response = payload;
    request.log.error(log, "error response");
  }
});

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

const PORT = process.env.PORT ? Number(process.env.PORT) : 3001;

app
  .listen({ port: PORT, host: "0.0.0.0" })
  .then(() => console.log(`Server on http://localhost:${PORT}`));
