import { AtpAgent, type AtpSessionData } from "@atproto/api";
import type { Env } from "../index";

const SESSION_KEY = "bsky_session_cache";
const REFRESH_MARGIN_MS = 3 * 60 * 1000; // refresh 3 min before JWT expiry

type CachedSessionEntry = {
  handle: string;
  session: AtpSessionData;
  expMs: number;
};

let memoryCache: CachedSessionEntry | null = null;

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

/**
 * Returns an authenticated AtpAgent reusing cached JWT session from isolate memory
 * or D1 (`cron_settings.bsky_session_cache`) to avoid hammering `createSession`
 * rate limits and wasting subrequests/CPU on every tick or HTTP call.
 */
export async function getAuthenticatedAgent(env: Env, forceFresh = false): Promise<AtpAgent> {
  const handle = env.BLUESKY_HANDLE;
  const password = env.BLUESKY_APP_PASSWORD;
  if (!handle || !password) {
    throw new Error("BLUESKY_HANDLE and BLUESKY_APP_PASSWORD are required");
  }

  const normalizedHandle = handle.replace(/^@/, "").toLowerCase();
  const now = Date.now();

  let persistSession: AtpSessionData | null = null;
  const agent = new AtpAgent({
    service: "https://bsky.social",
    persistSession: (_evt, sess) => {
      if (sess) persistSession = sess;
    },
  });

  if (!forceFresh) {
    // 1. Fast isolate-memory hit (0 D1 reads)
    if (
      memoryCache &&
      memoryCache.handle === normalizedHandle &&
      memoryCache.expMs - REFRESH_MARGIN_MS > now
    ) {
      try {
        await agent.resumeSession(memoryCache.session);
        return agent;
      } catch {
        memoryCache = null;
      }
    }

    // 2. D1 cached session hit (1 tiny PK lookup, saves 1 external auth subrequest + CPU)
    try {
      const row = await env.DB.prepare("SELECT value FROM cron_settings WHERE key = ?")
        .bind(SESSION_KEY)
        .first<{ value: string }>();

      if (row?.value) {
        const parsed = JSON.parse(row.value) as CachedSessionEntry;
        if (parsed.handle === normalizedHandle && parsed.session?.accessJwt) {
          const expMs = parsed.expMs || parseJwtExpMs(parsed.session.accessJwt);
          if (expMs - REFRESH_MARGIN_MS > now) {
            await agent.resumeSession(parsed.session);
            memoryCache = { handle: normalizedHandle, session: parsed.session, expMs };
            return agent;
          }
        }
      }
    } catch {
      // Fall through to login
    }
  }

  // 3. Full login & persist new session
  await agent.login({ identifier: handle, password });
  const activeSession = persistSession ?? agent.session;
  if (activeSession) {
    const expMs = parseJwtExpMs(activeSession.accessJwt) || now + 90 * 60 * 1000;
    const entry: CachedSessionEntry = {
      handle: normalizedHandle,
      session: activeSession,
      expMs,
    };
    memoryCache = entry;
    await env.DB.prepare(
      `INSERT INTO cron_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    )
      .bind(SESSION_KEY, JSON.stringify(entry))
      .run()
      .catch(() => {});
  }

  return agent;
}
