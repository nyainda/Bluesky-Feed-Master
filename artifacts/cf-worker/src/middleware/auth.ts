import type { Context, Next } from "hono";
import type { Env } from "../index";

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function extractApiKey(c: Context): string | null {
  const auth = c.req.header("Authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const headerKey = c.req.header("X-API-Key")?.trim();
  if (headerKey) return headerKey;
  return null;
}

/**
 * Protects `/api/*` and `/mcp` when `env.ADMIN_API_KEY` is configured.
 * Public ATProto XRPC routes (`/.well-known/*`, `/xrpc/*`), `/api/healthz`,
 * `/api/geo`, `/api/auth/status`, and public RSS feeds (`/api/feeds/:id/rss`)
 * remain open so Bluesky AppView and feed readers continue working uninterrupted.
 */
export async function requireAdminAuth(c: Context<{ Bindings: Env }>, next: Next) {
  const configuredKey = c.env.ADMIN_API_KEY?.trim();
  if (!configuredKey) {
    return next();
  }

  const path = new URL(c.req.url).pathname;
  if (
    path === "/api/healthz" ||
    path === "/api/geo" ||
    path === "/api/auth/status" ||
    /^\/api\/feeds\/\d+\/rss$/.test(path)
  ) {
    return next();
  }

  const provided = extractApiKey(c);
  if (!provided || !constantTimeEqual(provided, configuredKey)) {
    return c.json(
      {
        error: "Unauthorized",
        message: "Valid Bearer token or X-API-Key header required",
      },
      401,
    );
  }

  return next();
}
