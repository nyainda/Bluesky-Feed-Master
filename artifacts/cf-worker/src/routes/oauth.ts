import { Hono } from "hono";
import { AtpAgent } from "@atproto/api";
import {
  constantTimeEqual,
  generateOpaqueToken,
  sha256Hex,
  verifyPasswordPBKDF2,
  verifyPkceS256,
} from "../lib/crypto";
import type { HonoAppEnv } from "../middleware/auth";

const route = new Hono<HonoAppEnv>();

const ALL_MCP_SCOPES = ["mcp:use", "feeds:read", "feeds:write", "posts:write", "audience:write"];

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// RFC 9728 OAuth Protected Resource Metadata
route.get("/.well-known/oauth-protected-resource", (c) => {
  const origin = new URL(c.req.url).origin;
  return c.json({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ["header", "query"],
    scopes_supported: ALL_MCP_SCOPES,
    resource_documentation: `${origin}/api/mcp/info`,
  });
});

// RFC 8414 OAuth 2.1 Authorization Server Metadata
route.get("/.well-known/oauth-authorization-server", (c) => {
  const origin = new URL(c.req.url).origin;
  return c.json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    scopes_supported: ALL_MCP_SCOPES,
  });
});

// RFC 7591 Dynamic Client Registration (used automatically by Cursor, Claude, Inspector, etc.)
route.post("/oauth/register", async (c) => {
  let body: { client_name?: string; redirect_uris?: string[] } = {};
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_client_metadata" }, 400);
  }

  const clientName = body.client_name?.trim() || "MCP Client";
  const redirectUris = Array.isArray(body.redirect_uris)
    ? body.redirect_uris.map((u) => String(u).trim()).filter(Boolean)
    : [];

  if (redirectUris.length === 0) {
    return c.json({ error: "invalid_redirect_uri", error_description: "At least one redirect_uri required" }, 400);
  }

  const clientId = generateOpaqueToken("ff_cli_");
  await c.env.DB.prepare(
    `INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, is_public) VALUES (?, ?, ?, 1)`,
  )
    .bind(clientId, clientName, JSON.stringify(redirectUris))
    .run();

  return c.json(
    {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    },
    201,
  );
});

function renderAuthorizeHtml(params: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scope: string;
  resource: string;
  error?: string;
}): string {
  const scopes = (params.scope || "mcp:use feeds:read feeds:write posts:write").split(/\s+/).filter(Boolean);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Authorize MCP Client — FeedForge</title>
<style>
  body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:#090d16; color:#e2e8f0; display:flex; min-height:100vh; align-items:center; justify-content:center; padding:16px; }
  .card { width:100%; max-width:440px; background:#111827; border:1px solid #1e293b; border-radius:16px; padding:28px; box-shadow:0 20px 50px rgba(0,0,0,.5); }
  h1 { margin:0 0 6px; font-size:20px; }
  p { margin:0 0 18px; color:#94a3b8; font-size:13px; line-height:1.5; }
  label { display:block; font-size:12px; font-weight:600; color:#cbd5e1; margin-bottom:6px; }
  input { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:8px; border:1px solid #334155; background:#0b1120; color:#f8fafc; font-size:14px; margin-bottom:14px; }
  .scopes { display:flex; flex-wrap:wrap; gap:6px; margin:10px 0 18px; }
  .scope { font-family:monospace; font-size:11px; padding:4px 8px; border-radius:999px; background:#1d4ed822; border:1px solid #3b82f655; color:#93c5fd; }
  .err { background:#7f1d1d44; border:1px solid #ef4444; color:#fca5a5; padding:10px; border-radius:8px; font-size:12px; margin-bottom:14px; }
  button { width:100%; padding:11px; border:0; border-radius:10px; background:#2563eb; color:#fff; font-weight:600; font-size:14px; cursor:pointer; }
  button:hover { background:#1d4ed8; }
</style>
</head>
<body>
<div class="card">
  <h1>Authorize MCP Connection</h1>
  <p>Client <code>${escapeHtml(params.clientId)}</code> requests access to your FeedForge feeds, Bluesky composer, and analytics via OAuth 2.1 PKCE.</p>
  <div class="scopes">${scopes.map((s) => `<span class="scope">${escapeHtml(s)}</span>`).join("")}</div>
  ${params.error ? `<div class="err">${escapeHtml(params.error)}</div>` : ""}
  <form method="post" action="/oauth/authorize">
    <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
    <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
    <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
    <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
    <input type="hidden" name="scope" value="${escapeHtml(scopes.join(" "))}" />
    <input type="hidden" name="resource" value="${escapeHtml(params.resource)}" />
    <label for="identifier">Email, Workspace Slug, Bluesky Handle, or Admin Key</label>
    <input id="identifier" name="identifier" placeholder="user@example.com or handle.bsky.social or ADMIN_API_KEY" required />
    <label for="secret">Password / Bluesky App Password (leave blank if using Admin Key above)</label>
    <input id="secret" name="secret" type="password" placeholder="••••••••" />
    <button type="submit">Approve &amp; Connect MCP Client</button>
  </form>
</div>
</body>
</html>`;
}

// GET /oauth/authorize — render login + scope approval screen
route.get("/oauth/authorize", (c) => {
  const q = c.req.query();
  if (!q.client_id || !q.redirect_uri || !q.code_challenge) {
    return c.text("Missing required OAuth 2.1 PKCE params (client_id, redirect_uri, code_challenge)", 400);
  }
  const html = renderAuthorizeHtml({
    clientId: q.client_id,
    redirectUri: q.redirect_uri,
    codeChallenge: q.code_challenge,
    state: q.state || "",
    scope: q.scope || ALL_MCP_SCOPES.join(" "),
    resource: q.resource || `${new URL(c.req.url).origin}/mcp`,
  });
  return c.html(html);
});

// POST /oauth/authorize — verify credentials and issue short-lived PKCE auth code
route.post("/oauth/authorize", async (c) => {
  const form = await c.req.parseBody();
  const clientId = String(form.client_id ?? "");
  const redirectUri = String(form.redirect_uri ?? "");
  const codeChallenge = String(form.code_challenge ?? "");
  const state = String(form.state ?? "");
  const scopeRaw = String(form.scope ?? ALL_MCP_SCOPES.join(" "));
  const resource = String(form.resource ?? `${new URL(c.req.url).origin}/mcp`);
  const identifier = String(form.identifier ?? "").trim();
  const secret = String(form.secret ?? "").trim();

  const renderErr = (error: string) =>
    c.html(
      renderAuthorizeHtml({
        clientId,
        redirectUri,
        codeChallenge,
        state,
        scope: scopeRaw,
        resource,
        error,
      }),
      401,
    );

  let tenantId: string | null = null;
  const adminKey = c.env.ADMIN_API_KEY?.trim();

  if (adminKey && (constantTimeEqual(identifier, adminKey) || constantTimeEqual(secret, adminKey))) {
    tenantId = "default";
  } else if (identifier && secret) {
    const user = await c.env.DB.prepare(
      "SELECT id, password_hash, is_active FROM tenants WHERE email = ? OR slug = ? OR bsky_handle = ?",
    )
      .bind(identifier.toLowerCase(), identifier.toLowerCase(), identifier.replace(/^@/, ""))
      .first<{ id: string; password_hash: string | null; is_active: number }>()
      .catch(() => null);

    if (user?.password_hash && user.is_active && (await verifyPasswordPBKDF2(secret, user.password_hash))) {
      tenantId = user.id;
    } else {
      // Allow direct Bluesky handle + App Password verification
      try {
        const agent = new AtpAgent({ service: "https://bsky.social" });
        await agent.login({ identifier: identifier.replace(/^@/, ""), password: secret });
        if (user) {
          tenantId = user.id;
        } else if (
          c.env.BLUESKY_HANDLE?.replace(/^@/, "").toLowerCase() ===
          identifier.replace(/^@/, "").toLowerCase()
        ) {
          tenantId = "default";
        }
      } catch {
        return renderErr("Invalid credentials — check email/password or Bluesky App Password.");
      }
    }
  }

  if (!tenantId) {
    return renderErr("Authentication required to approve this MCP connection.");
  }

  const scopes = scopeRaw
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => ALL_MCP_SCOPES.includes(s));

  const code = generateOpaqueToken("ff_code_");
  const codeHash = await sha256Hex(code);
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

  await c.env.DB.prepare(
    `INSERT INTO oauth_codes (code_hash, client_id, tenant_id, redirect_uri, code_challenge, code_challenge_method, resource, scopes_json, expires_at)
     VALUES (?, ?, ?, ?, ?, 'S256', ?, ?, ?)`,
  )
    .bind(
      codeHash,
      clientId,
      tenantId,
      redirectUri,
      codeChallenge,
      resource,
      JSON.stringify(scopes.length > 0 ? scopes : ["mcp:use"]),
      expiresAt,
    )
    .run();

  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  if (state) target.searchParams.set("state", state);
  return c.redirect(target.toString(), 302);
});

// POST /oauth/token — exchange PKCE auth code for scoped Bearer access token
route.post("/oauth/token", async (c) => {
  const ct = c.req.header("Content-Type") || "";
  let params: Record<string, string> = {};
  if (ct.includes("application/json")) {
    params = await c.req.json<Record<string, string>>().catch(() => ({}));
  } else {
    const body = await c.req.parseBody();
    for (const [k, v] of Object.entries(body)) params[k] = String(v);
  }

  if (params.grant_type !== "authorization_code") {
    return c.json({ error: "unsupported_grant_type" }, 400);
  }
  const code = params.code?.trim();
  const verifier = params.code_verifier?.trim();
  const redirectUri = params.redirect_uri?.trim();
  if (!code || !verifier) {
    return c.json({ error: "invalid_request", error_description: "code and code_verifier required" }, 400);
  }

  const codeHash = await sha256Hex(code);
  const row = await c.env.DB.prepare(
    `SELECT client_id, tenant_id, redirect_uri, code_challenge, resource, scopes_json, expires_at, used_at
     FROM oauth_codes WHERE code_hash = ?`,
  )
    .bind(codeHash)
    .first<{
      client_id: string;
      tenant_id: string;
      redirect_uri: string;
      code_challenge: string;
      resource: string | null;
      scopes_json: string;
      expires_at: string;
      used_at: string | null;
    }>();

  if (!row || row.used_at || new Date(row.expires_at).getTime() <= Date.now()) {
    return c.json({ error: "invalid_grant", error_description: "Authorization code expired or reused" }, 400);
  }
  if (redirectUri && redirectUri !== row.redirect_uri) {
    return c.json({ error: "invalid_grant", error_description: "redirect_uri mismatch" }, 400);
  }
  if (!(await verifyPkceS256(verifier, row.code_challenge))) {
    return c.json({ error: "invalid_grant", error_description: "PKCE code_verifier mismatch" }, 400);
  }
  // Enforce RFC 8707 resource indicator match if provided
  if (params.resource && row.resource && params.resource.replace(/\/+$/, "") !== row.resource.replace(/\/+$/, "")) {
    return c.json({ error: "invalid_target", error_description: "resource audience mismatch" }, 400);
  }

  await c.env.DB.prepare("UPDATE oauth_codes SET used_at = datetime('now') WHERE code_hash = ?")
    .bind(codeHash)
    .run();

  const accessToken = generateOpaqueToken("ff_oauth_");
  const tokenHash = await sha256Hex(accessToken);
  const tokenId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 90 * 86_400_000).toISOString();

  await c.env.DB.prepare(
    `INSERT INTO api_tokens (id, tenant_id, name, token_prefix, token_hash, scopes_json, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      tokenId,
      row.tenant_id,
      `OAuth (${row.client_id.slice(0, 12)})`,
      accessToken.slice(0, 14),
      tokenHash,
      row.scopes_json,
      expiresAt,
    )
    .run();

  let scopes: string[] = [];
  try {
    scopes = JSON.parse(row.scopes_json);
  } catch {
    scopes = ["mcp:use"];
  }

  return c.json({
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: 90 * 86_400,
    scope: scopes.join(" "),
  });
});

export default route;
