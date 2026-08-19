import "dotenv/config"; // Load env vars before anything else!
import dns from "dns";
import type { FastifyError } from "fastify";
import fastify from "fastify";
import fastifySwagger from "@fastify/swagger";
import fastifySwaggerUi from "@fastify/swagger-ui";
import fastifySensible from "@fastify/sensible";
import helmet from "@fastify/helmet";
import websocket from "@fastify/websocket";
import clerkAuthPlugin from "./plugins/clerk.js";
import clerkRelayPlugin from "./plugins/clerk-relay.js";
import realtimePlugin from "./plugins/realtime.js";
import websocketChatListPlugin from "./plugins/websocketChats-update.js";
import websocketChatPlugin from "./plugins/websocket.js";
import { ChatService } from "./services/chat.service.js";
import routes from "./routes/index.js";
import { initCouch } from "./db/couch.js";
import * as cache from "./db/cache.js";
import { broadcastToChat } from "./utils/broadcast.js";

dns.setDefaultResultOrder("ipv4first");

const app = fastify({ logger: true });

// Real-time infrastructure (userListClients + broadcastToUser) first so
// routes and WS plugins can use it.
await app.register(realtimePlugin);
await app.register(clerkAuthPlugin);
await app.register(fastifySensible);

app.register(fastifySwagger, {
  openapi: {
    info: {
      title: "Chat Demo API",
      description: "API documentation for Chat Demo backend",
      version: "1.0.0",
    },
  },
});

app.decorate("broadcastToChat", broadcastToChat);

await app.register(websocket);

await app.register(websocketChatListPlugin);
await app.register(websocketChatPlugin);
await app.register(helmet, {
  // JSON API — CSP belongs on the web frontend that renders HTML. Keeping
  // the default here would also break @fastify/swagger-ui's inline styles.
  contentSecurityPolicy: false,
  // The Next.js/Flutter clients are different origins by design, so the API
  // must remain loadable cross-origin.
  crossOriginResourcePolicy: { policy: "cross-origin" },
});

await app.register(import("@fastify/cors"), {
  origin: [
    // Flutter web's dev server uses a random localhost port.
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
    // Real deployments go here via CORS_ORIGINS (comma-separated origins,
    // e.g. CORS_ORIGINS=https://chat.example.com,https://admin.example.com).
    ...(process.env.CORS_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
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

// L1: the Swagger UI (and its /docs/json schema dump) is a dev/debug tool —
// keep it out of production deployments, where it would advertise the full
// API surface to anyone who probes the host.
if (process.env.NODE_ENV !== "production") {
  app.register(fastifySwaggerUi, {
    routePrefix: "/docs",
  });
}

app.register(import("@fastify/rate-limit"), {
  max: 100, // 100 requests
  timeWindow: "1 minute",
  keyGenerator: (req: any) => req.auth?.userId || req.ip,
});

// Data layer: CouchDB is the sole datastore (migrated from Firestore — see
// COUCHDB_MIGRATION.md). Boot creates the 7 entity DBs + Mango indexes
// idempotently; requires `COUCHDB_URL` (the local dev container's URL).
try {
  await initCouch();
  console.log("CouchDB: ready (" + process.env.COUCHDB_URL?.replace(/\/\/[^@]*@/, "//***@") + ")");
} catch (err) {
  console.error(
    "CouchDB not configured:",
    err instanceof Error ? err.message : err,
    "\nSet COUCHDB_URL (see .env.example / COUCHDB_MIGRATION.md).",
  );
  process.exit(1);
}
// Optional Redis cache — non-fatal (see db/cache.ts). CouchDB stays the sole
// source of truth; the cache is a read-through layer with explicit
// invalidation + TTL safety nets.
await cache.init();
app.decorate("chatService", new ChatService());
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
  } else if (statusCode >= 500) {
    // Server-side failures must not leak internals (stack traces, CouchDB/
    // Cloudinary messages) to clients — the full error stays in the logs.
    request.log.error(error);
    reply.code(statusCode).send({ error: "Internal server error" });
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
