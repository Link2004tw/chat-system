import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { importJWK, jwtVerify, type JWK } from "jose";
import { verifyToken } from "@clerk/fastify";

// Clerk's FAPI forbids sending both `Origin` (auto-set by browsers) and
// `Authorization` headers together. On web the flutter SDK must therefore
// not call Clerk directly — instead it sends these requests to us, and we
// relay them server-to-server (no Origin header), where Authorization works.
//
// The relay is NOT a general-purpose proxy:
//  - Only the browser SDK's own Frontend-API surface is forwarded
//    (`/v1/client`, `/v1/me`, `/v1/instance`, `/v1/dev_browser`). Admin
//    Backend-API endpoints (`/v1/users`, `/v1/sessions`, `/v1/instances`,
//    ...) return 404 so this server can never be used as a stepping stone
//    to Clerk's admin surface.
//  - When an `authorization` header is present it must be a valid Clerk JWT
//    (verified exactly like the REST/WS paths); anonymous bootstrap calls
//    without a header still pass.
//
// NOTE: we use `node:https.request` rather than global `fetch` on purpose.
// `fetch` (undici) prefers IPv6, and this host has no working IPv6 route, so
// `fetch` times out against Clerk even though IPv4 works. The built-in
// http(s) modules use Happy Eyeballs and fall back to IPv4.
/** Clerk Frontend API base URL: `CLERK_FRONTEND_API` if set, else derived
 *  from the publishable key (`pk_(test|live)_<base64(domain$)>`). */
function resolveClerkFrontendApi(): string {
  const explicit = process.env.CLERK_FRONTEND_API?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const encoded = (process.env.CLERK_PUBLISHABLE_KEY ?? "").split("_")[2];
  if (encoded) {
    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    const domain = decoded.split("$")[0];
    if (domain) return `https://${domain}`;
  }
  throw new Error(
    "Set CLERK_FRONTEND_API (or CLERK_PUBLISHABLE_KEY) so the Clerk relay knows the Frontend API URL",
  );
}

const CLERK_FRONTEND_API = resolveClerkFrontendApi();

const RELAY_PREFIX = "/api/clerk/v1/";

// Paths the browser Clerk SDK legitimately hits on the Frontend API.
// Anything else under /v1/* is the Backend API and must not be reachable
// through the relay.
const FRONTEND_PATH_PREFIXES = ["client", "me", "instance", "dev_browser", "health", "environment", "organizations"];

function isAllowedFrontendPath(wildcard: string): boolean {
  return FRONTEND_PATH_PREFIXES.some(
    (prefix) => wildcard === prefix || wildcard.startsWith(`${prefix}/`),
  );
}

interface UpstreamResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

const MAX_BODY_BYTES = 20 * 1024 * 1024;
const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [0, 750, 2000];
const CONNECT_TIMEOUT_MS = 15_000;

// Network-level errors that are safe to retry (the connection never
// completed, so the request was not processed upstream).
const TRANSIENT_CODES = new Set([
  "ETIMEDOUT",
  "ENETUNREACH",
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "EAI_AGAIN",
]);

// The Flutter SDK authenticates most Frontend-API calls with Clerk *client*
// tokens (short-lived JWTs signed by the instance key whose payload is
// `{ id, rotating_token }`, no `kid`). Those are not session tokens, so
// @clerk/fastify's `verifyToken` rejects them (no kid → no JWKS match) even
// though the signature is valid. We therefore fall back to signature-only
// verification against the instance's well-known JWKS, which accepts both
// session and client tokens while still rejecting anything not signed by
// Clerk. The JWKS is fetched with node:https (not global fetch — undici
// prefers IPv6, which this host lacks) and cached for 5 minutes.
const JWKS_URL = `${CLERK_FRONTEND_API}/.well-known/jwks.json`;
const JWKS_TTL_MS = 5 * 60 * 1000;
let jwksCache: { keys: JWK[]; fetchedAt: number } | undefined;

function fetchJwks(): Promise<{ keys: JWK[] }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      JWKS_URL,
      { family: 4, method: "GET" },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.setTimeout(CONNECT_TIMEOUT_MS, () => {
      req.destroy(new Error("Relay JWKS fetch timed out"));
    });
    req.on("error", reject);
    req.end();
  });
}

async function getJwksKeys(): Promise<JWK[]> {
  if (jwksCache && Date.now() - jwksCache.fetchedAt < JWKS_TTL_MS) {
    return jwksCache.keys;
  }
  const { keys } = await fetchJwks();
  jwksCache = { keys, fetchedAt: Date.now() };
  return keys;
}

async function hasValidClerkSignature(token: string): Promise<boolean> {
  for (const jwk of await getJwksKeys()) {
    try {
      const key = await importJWK(jwk);
      await jwtVerify(token, key, { algorithms: ["RS256", "ES256"] });
      return true;
    } catch {
      // Try the next key (instances normally have exactly one).
    }
  }
  return false;
}

// Gate 2: a supplied authorization header must be a valid Clerk JWT. Session
// tokens are verified with full claims; anything else (e.g. client tokens)
// must still be signed by Clerk, so reject only unsigned/garbage tokens.
async function isClerkJwt(token: string): Promise<boolean> {
  try {
    await verifyToken(token, {
      secretKey: process.env.CLERK_SECRET_KEY!,
      jwtKey: process.env.CLERK_JWT_KEY || undefined,
    });
    return true;
  } catch {
    // Not a session token (e.g. a client token with no `kid`) — verify the
    // signature instead so the request can still be relayed to Clerk.
  }
  return hasValidClerkSignature(token);
}

function forwardOnce(
  method: string,
  target: URL,
  headers: Record<string, string>,
  body: Buffer | undefined,
): Promise<UpstreamResponse> {
  const request = target.protocol === "http:" ? httpRequest : httpsRequest;

  return new Promise((resolve, reject) => {
    const req = request(
      target,
      {
        method,
        // This host has no working IPv6 route; force IPv4 so the connect
        // cannot get stuck on (or exhaust time trying) dead addresses.
        family: 4,
        headers: {
          ...headers,
          ...(body ? { "content-length": body.length } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) {
            req.destroy(new Error("Relay response too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 502,
            headers: res.headers as Record<string, string>,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.setTimeout(CONNECT_TIMEOUT_MS, () => {
      const err = new Error("Relay request timed out") as NodeJS.ErrnoException;
      err.code = "ETIMEDOUT";
      req.destroy(err);
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function isTransientError(err: unknown): boolean {
  if (err instanceof AggregateError) {
    return err.errors.some((e) => isTransientError(e));
  }
  const code = (err as NodeJS.ErrnoException).code ?? "";
  const message = (err as Error).message ?? "";
  return TRANSIENT_CODES.has(code) || /socket hang up/i.test(message);
}

async function forward(
  method: string,
  target: URL,
  headers: Record<string, string>,
  body: Buffer | undefined,
): Promise<UpstreamResponse> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, BACKOFF_MS[attempt] ?? 2000));
    }
    try {
      return await forwardOnce(method, target, headers, body);
    } catch (err) {
      lastErr = err;
      if (!isTransientError(err) || attempt === MAX_ATTEMPTS - 1) {
        throw err;
      }
    }
  }
  throw lastErr;
}

/**
 * Relay gate — runs as an onRequest hook so it executes BEFORE the global
 * @clerk/fastify preHandler middleware. Sending a reply here short-circuits
 * the request: the middleware never sees the token and therefore cannot
 * throw on a malformed one (which would surface as an unhandled 500).
 */
async function relayGate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const rawUrl = request.raw.url ?? "";
  const queryIdx = rawUrl.indexOf("?");
  const path = queryIdx >= 0 ? rawUrl.slice(0, queryIdx) : rawUrl;
  const wildcard = path.startsWith(RELAY_PREFIX) ? path.slice(RELAY_PREFIX.length) : "";

  // Gate 1: only the browser SDK's Frontend-API paths are relayable.
  if (!isAllowedFrontendPath(wildcard)) {
    request.log.warn({ wildcard }, "Clerk relay: disallowed path");
    reply.code(404).send({ error: "Not found" });
    return;
  }

  // Gate 2: a supplied authorization header must be a valid Clerk JWT.
  const rawAuth = request.headers["authorization"];
  if (rawAuth) {
    const token = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    const jwt = token.startsWith("Bearer ") ? token.slice(7).trim() : token.trim();
    if (!(await isClerkJwt(jwt))) {
      request.log.warn({}, "Clerk relay: invalid authorization header");
      reply.code(401).send({ error: "Unauthorized" });
    }
  }
}

export default async function clerkRelayPlugin(app: FastifyInstance) {
  // Fastify has no default parser for urlencoded bodies; keep the raw string
  // so we can forward it verbatim to Clerk.
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request, body, done) => done(null, body),
  );

  // Avatar uploads arrive as `multipart/form-data` (Clerk's `updateUserImage`
  // posts the file with a boundary). Keep the raw bytes and the original
  // content-type so the boundary survives the relay.
  app.addContentTypeParser("multipart/form-data", { parseAs: "buffer" }, (_request, body, done) =>
    done(null, body),
  );

  app.all<{ Params: { "*": string } }>(
    `${RELAY_PREFIX}*`,
    {
      bodyLimit: 10 * 1024 * 1024,
      onRequest: relayGate,
      // Exempt from the coarse global 100 req/min band (@fastify/rate-limit):
      // the SDK's session-token poll + client refresh + every sign-in step all
      // flow through here, and a 429 at startup surfaces as a fatal ClerkError
      // client-side. This route keeps its own gates (path allowlist + JWT
      // verification) and Clerk's upstream limits still apply.
      config: { rateLimit: false },
    },
    async (request, reply) => {
      const wildcard = request.params["*"];

      const rawUrl = request.raw.url ?? "";
      const queryIdx = rawUrl.indexOf("?");
      const query = queryIdx >= 0 ? rawUrl.slice(queryIdx) : "";

      const target = new URL(`${CLERK_FRONTEND_API}/v1/${wildcard}${query}`);

      const headers: Record<string, string> = {};
      for (const name of ["authorization", "accept", "accept-language"]) {
        const value = request.headers[name];
        if (value) headers[name] = Array.isArray(value) ? value.join(", ") : value;
      }

      let body: Buffer | undefined;
      const contentType = request.headers["content-type"];
      if (contentType) headers["content-type"] = contentType;
      if (request.method !== "GET" && request.method !== "HEAD") {
        const parsed = request.body as Record<string, unknown> | string | Buffer | undefined;
        let raw: Buffer | string | undefined;
        if (typeof parsed === "string") {
          raw = parsed;
        } else if (Buffer.isBuffer(parsed)) {
          // multipart/form-data — forward the bytes verbatim.
          raw = parsed;
        } else if (parsed && typeof parsed === "object") {
          // Clerk web requests are flat form-urlencoded key/value pairs.
          raw = new URLSearchParams(
            Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)])),
          ).toString();
        }
        if (raw instanceof Buffer) {
          body = raw;
        } else if (typeof raw === "string") {
          body = Buffer.from(raw, "utf8");
        }
      }

      try {
        const upstream = await forward(request.method, target, headers, body);

        const responseHeaders: Record<string, string> = {
          "content-type": upstream.headers["content-type"] ?? "application/json",
        };
        const authorization = upstream.headers["authorization"];
        if (authorization) responseHeaders["authorization"] = authorization;

        return reply.code(upstream.status).headers(responseHeaders).send(upstream.body);
      } catch (err) {
        request.log.error({ err, target: target.toString() }, "Clerk relay failed");
        return reply.code(502).send({ error: "Clerk relay failed" });
      }
    },
  );
}
