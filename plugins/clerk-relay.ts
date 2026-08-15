import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { FastifyInstance } from "fastify";

// Clerk's FAPI forbids sending both `Origin` (auto-set by browsers) and
// `Authorization` headers together. On web the flutter SDK must therefore
// not call Clerk directly — instead it sends these requests to us, and we
// relay them server-to-server (no Origin header), where Authorization works.
//
// NOTE: we use `node:https.request` rather than global `fetch` on purpose.
// `fetch` (undici) prefers IPv6, and this host has no working IPv6 route, so
// `fetch` times out against Clerk even though IPv4 works. The built-in
// http(s) modules use Happy Eyeballs and fall back to IPv4.
const CLERK_FRONTEND_API =
  process.env.CLERK_FRONTEND_API ??
  "https://harmless-bunny-39.clerk.accounts.dev";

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
  app.addContentTypeParser(
    "multipart/form-data",
    { parseAs: "buffer" },
    (_request, body, done) => done(null, body),
  );

  app.all<{ Params: { "*": string } }>(
    "/api/clerk/v1/*",
    { bodyLimit: 10 * 1024 * 1024 },
    async (request, reply) => {
      const wildcard = request.params["*"];
      const rawUrl = request.raw.url ?? "";
      const queryIdx = rawUrl.indexOf("?");
      const query = queryIdx >= 0 ? rawUrl.slice(queryIdx) : "";

      const target = new URL(
        `${CLERK_FRONTEND_API}/v1/${wildcard}${query}`,
      );

      const headers: Record<string, string> = {};
      for (const name of ["authorization", "accept", "accept-language"]) {
        const value = request.headers[name];
        if (value) headers[name] = Array.isArray(value) ? value.join(", ") : value;
      }

      let body: Buffer | undefined;
      const contentType = request.headers["content-type"];
      if (contentType) headers["content-type"] = contentType;
      if (request.method !== "GET" && request.method !== "HEAD") {
        const parsed = request.body as
          | Record<string, unknown>
          | string
          | Buffer
          | undefined;
        let raw: Buffer | string | undefined;
        if (typeof parsed === "string") {
          raw = parsed;
        } else if (Buffer.isBuffer(parsed)) {
          // multipart/form-data — forward the bytes verbatim.
          raw = parsed;
        } else if (parsed && typeof parsed === "object") {
          // Clerk web requests are flat form-urlencoded key/value pairs.
          raw = new URLSearchParams(
            Object.fromEntries(
              Object.entries(parsed).map(([k, v]) => [k, String(v)]),
            ),
          ).toString();
        }
        if (raw instanceof Buffer) {
          body = raw;
        } else if (typeof raw === "string") {
          body = Buffer.from(raw, "utf8");
        }
      }

      try {
        const upstream = await forward(
          request.method,
          target,
          headers,
          body,
        );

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