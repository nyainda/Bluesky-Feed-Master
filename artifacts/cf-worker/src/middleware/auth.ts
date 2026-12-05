import type { Context, Next } from "hono";
import { constantTimeEqual, sha256Hex } from "../lib/crypto";
import type { Env } from "../index";

export type AuthScope =
  | "feeds:read"
  | "feeds:write"
  | "posts:write"
  | "audience:write"
  | "mcp:use"
  | "admin"
  | "*";

export interface AuthContext {
  authenticated: boolean;
  tenantId: string;
  slug: string;
  role: string;
  plan: string;
  displayName: string;
  authMethod: "admin_key" | "api_token" | "oauth" | "session" | "open_default";
  scopes: string[];
  tokenId?: string;
}

export type HonoAppEnv = {
  Bindings: Env;
  Variables: { auth?: AuthContext };
};

export function extractBearerOrApiKey(c: Context): string | null {
  const auth = c.req.header("Authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const headerKey = c.req.header("X-API-Key")?.trim();
  if (headerKey) return headerKey;
  const queryToken = c.req.query("token")?.trim();
  if (queryToken) return queryToken;
  return null;
}

export function hasScope(auth: AuthContext | undefined, required: AuthScope): boolean {
  if (!auth) return false;
  if (auth.scopes.includes("*") || auth.scopes.includes("admin")) return true;
  if (auth.scopes.includes(required)) return true;
  // Write grants corresponding read
  if (required === "feeds:read" && auth.scopes.includes("feeds:write")) return true;
  return false;
}

export function getAuthContext(c: Context<HonoAppEnv>): AuthContext {
  return (
    c.get("auth") ?? {
      authenticated: false,
      tenantId: "default",
      slug: "owner",
      role: "owner",
      plan: "pro",
      displayName: "Workspace Owner",
      authMethod: "open_default",
      scopes: ["*"],
    }
  );
}

const PUBLIC_API_PATHS = new Set([
  "/api/healthz",
  "/api/geo",
  "/api/auth/status",
  "/api/auth/session",
  "/api/auth/login",
  "/api/auth/register",
]);

function isPublicPath(path: string): boolean {
  if (PUBLIC_API_PATHS.has(path)) return true;
  if (/^\/api\/feeds\/\d+\/rss$/.test(path)) return true;
  return false;
}

export async function resolveAuthFromRequest(
  c: Context<HonoAppEnv>,
): Promise<{ auth: AuthContext | null; errorReason?: string }> {
  const token = extractBearerOrApiKey(c);
  const configuredAdminKey = c.env.ADMIN_API_KEY?.trim();

  if (token) {
    // 1. Master ADMIN_API_KEY
    if (configuredAdminKey && constantTimeEqual(token, configuredAdminKey)) {
      return {
        auth: {
          authenticated: true,
          tenantId: "default",
          slug: "owner",
          role: "owner",
          plan: "pro",
          displayName: "Workspace Owner",
          authMethod: "admin_key",
          scopes: ["*"],
        },
      };
    }

    // 2. Scoped API / OAuth Bearer token (`ff_tok_...` or `ff_oauth_...`)
    const tokenHash = await sha256Hex(token);
    if (token.startsWith("ff_tok_") || token.startsWith("ff_oauth_")) {
      try {
        const row = await c.env.DB.prepare(
          `SELECT t.id, t.tenant_id, t.scopes_json, t.expires_at, t.revoked_at,
                  u.slug, u.role, u.plan, u.display_name, u.is_active
           FROM api_tokens t
           INNER JOIN tenants u ON u.id = t.tenant_id
           WHERE t.token_hash = ?`,
        )
          .bind(tokenHash)
          .first<{
            id: string;
            tenant_id: string;
            scopes_json: string;
            expires_at: string | null;
            revoked_at: string | null;
            slug: string;
            role: string;
            plan: string;
            display_name: string;
            is_active: number;
          }>();

        if (!row) return { auth: null, errorReason: "Invalid API token" };
        if (row.revoked_at) return { auth: null, errorReason: "API token has been revoked" };
        if (!row.is_active) return { auth: null, errorReason: "Account suspended" };
        if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
          return { auth: null, errorReason: "API token expired" };
        }

        let scopes: string[] = ["mcp:use", "feeds:read"];
        try {
          scopes = JSON.parse(row.scopes_json);
        } catch {
          // Keep safe default
        }

        c.executionCtx.waitUntil(
          c.env.DB.prepare("UPDATE api_tokens SET last_used_at = datetime('now') WHERE id = ?")
            .bind(row.id)
            .run()
            .catch(() => {}),
        );

        return {
          auth: {
            authenticated: true,
            tenantId: row.tenant_id,
            slug: row.slug,
            role: row.role,
            plan: row.plan,
            displayName: row.display_name,
            authMethod: token.startsWith("ff_oauth_") ? "oauth" : "api_token",
            scopes,
            tokenId: row.id,
          },
        };
      } catch {
        return { auth: null, errorReason: "Auth tables not initialized — run V3 migration" };
      }
    }

    // 3. Browser user session token (`ff_sess_...`)
    if (token.startsWith("ff_sess_")) {
      try {
        const sess = await c.env.DB.prepare(
          `SELECT s.tenant_id, s.expires_at, u.slug, u.role, u.plan, u.display_name, u.is_active
           FROM user_sessions s
           INNER JOIN tenants u ON u.id = s.tenant_id
           WHERE s.token_hash = ?`,
        )
          .bind(tokenHash)
          .first<{
            tenant_id: string;
            expires_at: string;
            slug: string;
            role: string;
            plan: string;
            display_name: string;
            is_active: number;
          }>();

        if (!sess) return { auth: null, errorReason: "Session not found" };
        if (!sess.is_active) return { auth: null, errorReason: "Account disabled" };
        if (new Date(sess.expires_at).getTime() <= Date.now()) {
          return { auth: null, errorReason: "Session expired" };
        }

        const scopes =
          sess.role === "owner"
            ? ["*"]
            : ["feeds:read", "feeds:write", "posts:write", "audience:write", "mcp:use"];

        return {
          auth: {
            authenticated: true,
            tenantId: sess.tenant_id,
            slug: sess.slug,
            role: sess.role,
            plan: sess.plan,
            displayName: sess.display_name,
            authMethod: "session",
            scopes,
          },
        };
      } catch {
        return { auth: null, errorReason: "Invalid session" };
      }
    }

    return { auth: null, errorReason: "Unrecognized token format" };
  }

  // No token provided: check if authentication is required on this deployment
  let hasPasswordedUsers = false;
  try {
    const row = await c.env.DB.prepare(
      "SELECT 1 AS ok FROM tenants WHERE password_hash IS NOT NULL LIMIT 1",
    ).first<{ ok: number }>();
    hasPasswordedUsers = Boolean(row?.ok);
  } catch {
    // Pre-migration D1 without tenants table
  }

  if (configuredAdminKey || hasPasswordedUsers) {
    return { auth: null, errorReason: "Authentication required" };
  }

  // Open single-owner workspace mode (backwards-compatible out of the box)
  return {
    auth: {
      authenticated: false,
      tenantId: "default",
      slug: "owner",
      role: "owner",
      plan: "pro",
      displayName: "Workspace Owner",
      authMethod: "open_default",
      scopes: ["*"],
    },
  };
}

/**
 * Middleware guarding `/api/*` and `/mcp` with multi-tenant sessions, scoped API/MCP tokens,
 * or legacy ADMIN_API_KEY, returning RFC 9728 WWW-Authenticate challenge on `/mcp` 401s.
 */
export async function requireAdminAuth(c: Context<HonoAppEnv>, next: Next) {
  const url = new URL(c.req.url);
  const path = url.pathname;

  if (isPublicPath(path)) {
    const { auth } = await resolveAuthFromRequest(c);
    if (auth) c.set("auth", auth);
    return next();
  }

  const { auth, errorReason } = await resolveAuthFromRequest(c);
  if (!auth) {
    if (path === "/mcp") {
      const resourceMetadataUrl = `${url.origin}/.well-known/oauth-protected-resource`;
      c.header(
        "WWW-Authenticate",
        `Bearer resource_metadata="${resourceMetadataUrl}", scope="mcp:use feeds:read feeds:write posts:write"`,
      );
    }
    return c.json(
      {
        error: "Unauthorized",
        message: errorReason || "Valid Bearer token, OAuth token, or session required",
      },
      401,
    );
  }

  c.set("auth", auth);
  return next();
}
