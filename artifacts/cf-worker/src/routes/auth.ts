import { Hono } from "hono";
import { AtpAgent } from "@atproto/api";
import {
  encryptSecret,
  generateOpaqueToken,
  hashPasswordPBKDF2,
  sha256Hex,
  verifyPasswordPBKDF2,
} from "../lib/crypto";
import { getEncryptionSeed } from "../lib/bsky-session";
import {
  extractBearerOrApiKey,
  getAuthContext,
  resolveAuthFromRequest,
  type HonoAppEnv,
} from "../middleware/auth";

const route = new Hono<HonoAppEnv>();

const VALID_SCOPES = new Set([
  "feeds:read",
  "feeds:write",
  "posts:write",
  "audience:write",
  "mcp:use",
  "admin",
]);

function sanitizeSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
}

async function createSessionForTenant(
  env: HonoAppEnv["Bindings"],
  tenantId: string,
  userAgent?: string | null,
): Promise<{ sessionToken: string; expiresAt: string }> {
  const sessionToken = generateOpaqueToken("ff_sess_");
  const tokenHash = await sha256Hex(sessionToken);
  const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();

  await env.DB.prepare(
    `INSERT INTO user_sessions (token_hash, tenant_id, user_agent, expires_at)
     VALUES (?, ?, ?, ?)`,
  )
    .bind(tokenHash, tenantId, (userAgent ?? "").slice(0, 200), expiresAt)
    .run();

  return { sessionToken, expiresAt };
}

// GET /api/auth/session — current identity, tenant info, and auth requirements
route.get("/auth/session", async (c) => {
  const configuredAdminKey = Boolean(c.env.ADMIN_API_KEY?.trim());
  let hasPasswordedUsers = false;
  try {
    const row = await c.env.DB.prepare(
      "SELECT 1 AS ok FROM tenants WHERE password_hash IS NOT NULL LIMIT 1",
    ).first<{ ok: number }>();
    hasPasswordedUsers = Boolean(row?.ok);
  } catch {
    // Pre-migration
  }

  const { auth } = await resolveAuthFromRequest(c);
  if (!auth) {
    return c.json({
      authenticated: false,
      authRequired: configuredAdminKey || hasPasswordedUsers,
      hasPasswordedUsers,
      adminKeyConfigured: configuredAdminKey,
      tenant: null,
      scopes: [],
    });
  }

  let bskyHandle: string | null = auth.tenantId === "default" ? c.env.BLUESKY_HANDLE || null : null;
  let bskyDid: string | null = auth.tenantId === "default" ? c.env.FEEDGEN_PUBLISHER_DID || null : null;
  let email: string | null = null;

  try {
    const row = await c.env.DB.prepare(
      "SELECT email, bsky_handle, bsky_did FROM tenants WHERE id = ?",
    )
      .bind(auth.tenantId)
      .first<{ email: string | null; bsky_handle: string | null; bsky_did: string | null }>();
    if (row) {
      email = row.email;
      bskyHandle = row.bsky_handle ?? bskyHandle;
      bskyDid = row.bsky_did ?? bskyDid;
    }
  } catch {
    // Pre-migration
  }

  return c.json({
    authenticated: auth.authenticated,
    authRequired: configuredAdminKey || hasPasswordedUsers,
    hasPasswordedUsers,
    adminKeyConfigured: configuredAdminKey,
    authMethod: auth.authMethod,
    scopes: auth.scopes,
    tenant: {
      id: auth.tenantId,
      slug: auth.slug,
      email,
      displayName: auth.displayName,
      role: auth.role,
      plan: auth.plan,
      bskyHandle,
      bskyDid,
    },
  });
});

// POST /api/auth/register — create a multi-tenant user workspace (plus optional Bluesky link)
route.post("/auth/register", async (c) => {
  let body: {
    email?: string;
    password?: string;
    displayName?: string;
    slug?: string;
    bskyHandle?: string;
    bskyAppPassword?: string;
  } = {};
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const email = body.email?.trim().toLowerCase() || "";
  const password = body.password || "";
  const displayName = body.displayName?.trim() || body.bskyHandle?.trim() || email.split("@")[0] || "";
  const rawSlug = body.slug?.trim() || displayName;
  const slug = sanitizeSlug(rawSlug) || `user-${crypto.randomUUID().slice(0, 6)}`;

  if (!email && !body.bskyHandle?.trim()) {
    return c.json({ error: "email or bskyHandle is required" }, 400);
  }
  if (password.length < 8) {
    return c.json({ error: "Password must be at least 8 characters" }, 400);
  }

  let bskyHandle: string | null = null;
  let bskyDid: string | null = null;
  let bskyAppPasswordEnc: string | null = null;

  if (body.bskyHandle?.trim() && body.bskyAppPassword?.trim()) {
    try {
      const agent = new AtpAgent({ service: "https://bsky.social" });
      await agent.login({
        identifier: body.bskyHandle.trim().replace(/^@/, ""),
        password: body.bskyAppPassword.trim(),
      });
      bskyHandle = agent.session?.handle ?? body.bskyHandle.trim();
      bskyDid = agent.session?.did ?? null;
      bskyAppPasswordEnc = await encryptSecret(body.bskyAppPassword.trim(), getEncryptionSeed(c.env));
    } catch (err) {
      return c.json(
        { error: "Bluesky App Password verification failed", message: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  }

  const tenantId = crypto.randomUUID();
  const passwordHash = await hashPasswordPBKDF2(password);

  try {
    await c.env.DB.prepare(
      `INSERT INTO tenants (id, slug, email, display_name, password_hash, role, plan, bsky_handle, bsky_did, bsky_app_password_enc, is_active)
       VALUES (?, ?, ?, ?, ?, 'member', 'free', ?, ?, ?, 1)`,
    )
      .bind(
        tenantId,
        slug,
        email || null,
        displayName,
        passwordHash,
        bskyHandle,
        bskyDid,
        bskyAppPasswordEnc,
      )
      .run();

    const { sessionToken, expiresAt } = await createSessionForTenant(
      c.env,
      tenantId,
      c.req.header("User-Agent"),
    );

    return c.json(
      {
        ok: true,
        sessionToken,
        expiresAt,
        tenant: {
          id: tenantId,
          slug,
          email: email || null,
          displayName,
          role: "member",
          plan: "free",
          bskyHandle,
          bskyDid,
        },
      },
      201,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("UNIQUE")) {
      return c.json({ error: "Account with that email or workspace slug already exists" }, 409);
    }
    return c.json({ error: "Registration failed", message: msg }, 500);
  }
});

// POST /api/auth/login — sign in via email/slug + password OR Bluesky handle + App Password
route.post("/auth/login", async (c) => {
  let body: {
    identifier?: string;
    password?: string;
    bskyHandle?: string;
    bskyAppPassword?: string;
  } = {};
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  // Option A: Bluesky Handle + App Password direct login
  if (body.bskyHandle?.trim() && body.bskyAppPassword?.trim()) {
    const cleanHandle = body.bskyHandle.trim().replace(/^@/, "");
    const appPassword = body.bskyAppPassword.trim();
    const agent = new AtpAgent({ service: "https://bsky.social" });
    try {
      await agent.login({ identifier: cleanHandle, password: appPassword });
    } catch (err) {
      return c.json(
        { error: "Bluesky authentication failed", message: err instanceof Error ? err.message : String(err) },
        401,
      );
    }

    const did = agent.session?.did;
    const verifiedHandle = agent.session?.handle ?? cleanHandle;
    const encryptedPw = await encryptSecret(appPassword, getEncryptionSeed(c.env));

    // Match owner if BLUESKY_HANDLE matches, else find/provision tenant by DID/handle
    const ownerHandle = c.env.BLUESKY_HANDLE?.replace(/^@/, "").toLowerCase();
    let tenantId: string;
    let role = "member";
    let slug = sanitizeSlug(verifiedHandle) || `bsky-${crypto.randomUUID().slice(0, 6)}`;
    let displayName = verifiedHandle;

    if (
      (ownerHandle && ownerHandle === verifiedHandle.toLowerCase()) ||
      (c.env.FEEDGEN_PUBLISHER_DID && did === c.env.FEEDGEN_PUBLISHER_DID)
    ) {
      tenantId = "default";
      role = "owner";
      slug = "owner";
      displayName = "Workspace Owner";
      await c.env.DB.prepare(
        `UPDATE tenants SET bsky_handle = ?, bsky_did = ?, bsky_app_password_enc = ?, updated_at = datetime('now')
         WHERE id = 'default'`,
      )
        .bind(verifiedHandle, did ?? null, encryptedPw)
        .run()
        .catch(() => {});
    } else {
      const existing = await c.env.DB.prepare(
        "SELECT id, slug, display_name, role FROM tenants WHERE bsky_did = ? OR bsky_handle = ?",
      )
        .bind(did ?? "", verifiedHandle)
        .first<{ id: string; slug: string; display_name: string; role: string }>();

      if (existing) {
        tenantId = existing.id;
        slug = existing.slug;
        displayName = existing.display_name;
        role = existing.role;
        await c.env.DB.prepare(
          `UPDATE tenants SET bsky_handle = ?, bsky_app_password_enc = ?, updated_at = datetime('now') WHERE id = ?`,
        )
          .bind(verifiedHandle, encryptedPw, tenantId)
          .run();
      } else {
        tenantId = crypto.randomUUID();
        await c.env.DB.prepare(
          `INSERT INTO tenants (id, slug, display_name, role, plan, bsky_handle, bsky_did, bsky_app_password_enc, is_active)
           VALUES (?, ?, ?, 'member', 'free', ?, ?, ?, 1)`,
        )
          .bind(tenantId, slug, verifiedHandle, verifiedHandle, did ?? null, encryptedPw)
          .run();
      }
    }

    const { sessionToken, expiresAt } = await createSessionForTenant(
      c.env,
      tenantId,
      c.req.header("User-Agent"),
    );

    return c.json({
      ok: true,
      sessionToken,
      expiresAt,
      tenant: {
        id: tenantId,
        slug,
        displayName,
        role,
        bskyHandle: verifiedHandle,
        bskyDid: did ?? null,
      },
    });
  }

  // Option B: FeedForge Email/Slug + Password login
  const identifier = body.identifier?.trim().toLowerCase() || "";
  const password = body.password || "";
  if (!identifier || !password) {
    return c.json({ error: "identifier and password (or bskyHandle + bskyAppPassword) required" }, 400);
  }

  const user = await c.env.DB.prepare(
    `SELECT id, slug, email, display_name, password_hash, role, plan, bsky_handle, bsky_did, is_active
     FROM tenants WHERE email = ? OR slug = ?`,
  )
    .bind(identifier, identifier)
    .first<{
      id: string;
      slug: string;
      email: string | null;
      display_name: string;
      password_hash: string | null;
      role: string;
      plan: string;
      bsky_handle: string | null;
      bsky_did: string | null;
      is_active: number;
    }>();

  if (!user || !user.password_hash || !(await verifyPasswordPBKDF2(password, user.password_hash))) {
    return c.json({ error: "Invalid email/workspace or password" }, 401);
  }
  if (!user.is_active) {
    return c.json({ error: "Account is disabled" }, 403);
  }

  const { sessionToken, expiresAt } = await createSessionForTenant(
    c.env,
    user.id,
    c.req.header("User-Agent"),
  );

  return c.json({
    ok: true,
    sessionToken,
    expiresAt,
    tenant: {
      id: user.id,
      slug: user.slug,
      email: user.email,
      displayName: user.display_name,
      role: user.role,
      plan: user.plan,
      bskyHandle: user.bsky_handle,
      bskyDid: user.bsky_did,
    },
  });
});

// POST /api/auth/logout
route.post("/auth/logout", async (c) => {
  const tok = extractBearerOrApiKey(c);
  if (tok && tok.startsWith("ff_sess_")) {
    const hash = await sha256Hex(tok);
    await c.env.DB.prepare("DELETE FROM user_sessions WHERE token_hash = ?")
      .bind(hash)
      .run()
      .catch(() => {});
  }
  return c.json({ ok: true });
});

// POST /api/auth/connect-bluesky — connect or rotate Bluesky handle + App Password for active tenant
route.post("/auth/connect-bluesky", async (c) => {
  const auth = getAuthContext(c);
  let body: { bskyHandle?: string; bskyAppPassword?: string } = {};
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const cleanHandle = body.bskyHandle?.trim().replace(/^@/, "");
  const appPassword = body.bskyAppPassword?.trim();
  if (!cleanHandle || !appPassword) {
    return c.json({ error: "bskyHandle and bskyAppPassword are required" }, 400);
  }

  const agent = new AtpAgent({ service: "https://bsky.social" });
  try {
    await agent.login({ identifier: cleanHandle, password: appPassword });
  } catch (err) {
    return c.json(
      { error: "Bluesky App Password login failed", message: err instanceof Error ? err.message : String(err) },
      400,
    );
  }

  const encrypted = await encryptSecret(appPassword, getEncryptionSeed(c.env));
  await c.env.DB.prepare(
    `UPDATE tenants SET bsky_handle = ?, bsky_did = ?, bsky_app_password_enc = ?, updated_at = datetime('now')
     WHERE id = ?`,
  )
    .bind(agent.session?.handle ?? cleanHandle, agent.session?.did ?? null, encrypted, auth.tenantId)
    .run();

  return c.json({
    ok: true,
    bskyHandle: agent.session?.handle ?? cleanHandle,
    bskyDid: agent.session?.did ?? null,
  });
});

// GET /api/auth/tokens — list tenant's scoped API / MCP tokens
route.get("/auth/tokens", async (c) => {
  const auth = getAuthContext(c);
  try {
    const res = await c.env.DB.prepare(
      `SELECT id, name, token_prefix, scopes_json, last_used_at, expires_at, revoked_at, created_at
       FROM api_tokens
       WHERE tenant_id = ?
       ORDER BY created_at DESC`,
    )
      .bind(auth.tenantId)
      .all<{
        id: string;
        name: string;
        token_prefix: string;
        scopes_json: string;
        last_used_at: string | null;
        expires_at: string | null;
        revoked_at: string | null;
        created_at: string;
      }>();

    return c.json({
      tokens: (res.results ?? []).map((t) => {
        let scopes: string[] = [];
        try {
          scopes = JSON.parse(t.scopes_json);
        } catch {
          // ignore
        }
        return {
          id: t.id,
          name: t.name,
          tokenPrefix: t.token_prefix,
          scopes,
          lastUsedAt: t.last_used_at,
          expiresAt: t.expires_at,
          revokedAt: t.revoked_at,
          createdAt: t.created_at,
        };
      }),
    });
  } catch {
    return c.json({ tokens: [] });
  }
});

// POST /api/auth/tokens — mint a new scoped API / MCP personal access token (plaintext returned ONCE)
route.post("/auth/tokens", async (c) => {
  const auth = getAuthContext(c);
  let body: { name?: string; scopes?: string[]; expiresInDays?: number } = {};
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const name = body.name?.trim() || "MCP Agent Token";
  const requestedScopes = Array.isArray(body.scopes) && body.scopes.length > 0
    ? body.scopes.filter((s) => VALID_SCOPES.has(s))
    : ["mcp:use", "feeds:read", "feeds:write", "posts:write"];

  // Prevent non-owners from minting admin scope
  const safeScopes =
    auth.role === "owner" || auth.scopes.includes("*")
      ? requestedScopes
      : requestedScopes.filter((s) => s !== "admin");

  const token = generateOpaqueToken("ff_tok_");
  const tokenPrefix = token.slice(0, 14);
  const tokenHash = await sha256Hex(token);
  const id = crypto.randomUUID();
  const expiresAt =
    body.expiresInDays && Number(body.expiresInDays) > 0
      ? new Date(Date.now() + Number(body.expiresInDays) * 86_400_000).toISOString()
      : null;

  await c.env.DB.prepare(
    `INSERT INTO api_tokens (id, tenant_id, name, token_prefix, token_hash, scopes_json, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, auth.tenantId, name, tokenPrefix, tokenHash, JSON.stringify(safeScopes), expiresAt)
    .run();

  return c.json(
    {
      ok: true,
      id,
      name,
      token,
      tokenPrefix,
      scopes: safeScopes,
      expiresAt,
    },
    201,
  );
});

// DELETE /api/auth/tokens/:id — revoke token immediately
route.delete("/auth/tokens/:id", async (c) => {
  const auth = getAuthContext(c);
  const id = c.req.param("id");
  await c.env.DB.prepare(
    `UPDATE api_tokens SET revoked_at = datetime('now') WHERE id = ? AND tenant_id = ?`,
  )
    .bind(id, auth.tenantId)
    .run();
  return c.json({ ok: true });
});

export default route;
