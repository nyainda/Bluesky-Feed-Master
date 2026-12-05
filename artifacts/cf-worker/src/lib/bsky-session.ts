import { AtpAgent, type AtpSessionData } from "@atproto/api";
import { decryptSecret } from "./crypto";
import type { Env } from "../index";

const SESSION_KEY_PREFIX = "bsky_session_cache:";
const REFRESH_MARGIN_MS = 3 * 60 * 1000;

type CachedSessionEntry = {
  handle: string;
  session: AtpSessionData;
  expMs: number;
};

const memoryCacheByTenant = new Map<string, CachedSessionEntry>();

function parseJwtExpMs(jwt: string | undefined): number {
  if (!jwt) return 0;
  try {
    const parts = jwt.split(".");
    if (parts.length < 2) return 0;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded)) as { exp?: number };
    return typeof payload.exp === "number" ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

export function getPublicAgent(): AtpAgent {
  return new AtpAgent({ service: "https://public.api.bsky.app" });
}

export function getEncryptionSeed(env: Env): string {
  return (
    env.TOKEN_ENCRYPTION_KEY?.trim() ||
    env.ADMIN_API_KEY?.trim() ||
    env.FEEDGEN_PUBLISHER_DID?.trim() ||
    "feedforge-fallback-seed-v1"
  );
}

export async function resolveTenantBlueskyCredentials(
  env: Env,
  tenantId = "default",
): Promise<{ handle: string; password: string; did?: string }> {
  if (tenantId && tenantId !== "default") {
    const row = await env.DB.prepare(
      `SELECT bsky_handle, bsky_did, bsky_app_password_enc
       FROM tenants WHERE id = ? AND is_active = 1`,
    )
      .bind(tenantId)
      .first<{
        bsky_handle: string | null;
        bsky_did: string | null;
        bsky_app_password_enc: string | null;
      }>()
      .catch(() => null);

    if (row?.bsky_handle && row?.bsky_app_password_enc) {
      const password = await decryptSecret(row.bsky_app_password_enc, getEncryptionSeed(env));
      return {
        handle: row.bsky_handle,
        password,
        did: row.bsky_did ?? undefined,
      };
    }
    throw new Error(`Tenant "${tenantId}" has not connected a Bluesky handle & App Password yet`);
  }

  // Default / owner tenant: prefer explicit DB override if stored, otherwise env secrets
  try {
    const row = await env.DB.prepare(
      `SELECT bsky_handle, bsky_did, bsky_app_password_enc
       FROM tenants WHERE id = 'default'`,
    ).first<{
      bsky_handle: string | null;
      bsky_did: string | null;
      bsky_app_password_enc: string | null;
    }>();
    if (row?.bsky_handle && row?.bsky_app_password_enc) {
      const password = await decryptSecret(row.bsky_app_password_enc, getEncryptionSeed(env));
      return {
        handle: row.bsky_handle,
        password,
        did: row.bsky_did ?? env.FEEDGEN_PUBLISHER_DID,
      };
    }
  } catch {
    // Tenants table may not exist pre-migration
  }

  if (!env.BLUESKY_HANDLE || !env.BLUESKY_APP_PASSWORD) {
    throw new Error("BLUESKY_HANDLE and BLUESKY_APP_PASSWORD are required");
  }
  return {
    handle: env.BLUESKY_HANDLE,
    password: env.BLUESKY_APP_PASSWORD,
    did: env.FEEDGEN_PUBLISHER_DID,
  };
}

/**
 * Returns an authenticated AtpAgent scoped to a tenant (`default` = workspace owner),
 * reusing cached JWT sessions from isolate memory and D1.
 */
export async function getAgentForTenant(
  env: Env,
  tenantId = "default",
  forceFresh = false,
): Promise<AtpAgent> {
  const creds = await resolveTenantBlueskyCredentials(env, tenantId);
  const normalizedHandle = creds.handle.replace(/^@/, "").toLowerCase();
  const cacheKey = `${tenantId}:${normalizedHandle}`;
  const now = Date.now();

  let persistSession: AtpSessionData | null = null;
  const agent = new AtpAgent({
    service: "https://bsky.social",
    persistSession: (_evt, sess) => {
      if (sess) persistSession = sess;
    },
  });

  if (!forceFresh) {
    const mem = memoryCacheByTenant.get(cacheKey);
    if (mem && mem.expMs - REFRESH_MARGIN_MS > now) {
      try {
        await agent.resumeSession(mem.session);
        return agent;
      } catch {
        memoryCacheByTenant.delete(cacheKey);
      }
    }

    const dbKey =
      tenantId === "default" ? "bsky_session_cache" : `${SESSION_KEY_PREFIX}${tenantId}`;
    try {
      const row = await env.DB.prepare("SELECT value FROM cron_settings WHERE key = ?")
        .bind(dbKey)
        .first<{ value: string }>();

      if (row?.value) {
        const parsed = JSON.parse(row.value) as CachedSessionEntry;
        if (parsed.handle === normalizedHandle && parsed.session?.accessJwt) {
          const expMs = parsed.expMs || parseJwtExpMs(parsed.session.accessJwt);
          if (expMs - REFRESH_MARGIN_MS > now) {
            await agent.resumeSession(parsed.session);
            memoryCacheByTenant.set(cacheKey, {
              handle: normalizedHandle,
              session: parsed.session,
              expMs,
            });
            return agent;
          }
        }
      }
    } catch {
      // Fall through to login
    }
  }

  await agent.login({ identifier: creds.handle, password: creds.password });
  const activeSession = persistSession ?? agent.session;
  if (activeSession) {
    const expMs = parseJwtExpMs(activeSession.accessJwt) || now + 90 * 60 * 1000;
    const entry: CachedSessionEntry = {
      handle: normalizedHandle,
      session: activeSession,
      expMs,
    };
    memoryCacheByTenant.set(cacheKey, entry);
    const dbKey =
      tenantId === "default" ? "bsky_session_cache" : `${SESSION_KEY_PREFIX}${tenantId}`;
    await env.DB.prepare(
      `INSERT INTO cron_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    )
      .bind(dbKey, JSON.stringify(entry))
      .run()
      .catch(() => {});
  }

  return agent;
}

/** Backwards-compatible owner session accessor used by cron jobs and existing routes. */
export async function getAuthenticatedAgent(env: Env, forceFresh = false): Promise<AtpAgent> {
  return getAgentForTenant(env, "default", forceFresh);
}
