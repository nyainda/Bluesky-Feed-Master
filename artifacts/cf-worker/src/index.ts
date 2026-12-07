import { Hono } from "hono";
import { cors } from "hono/cors";
import feedsRoute from "./routes/feeds";
import postsRoute from "./routes/posts";
import statsRoute from "./routes/stats";
import analyticsRoute from "./routes/analytics";
import audienceRoute from "./routes/audience";
import composeRoute from "./routes/compose";
import notificationsRoute from "./routes/notifications";
import xrpcRoute from "./routes/xrpc";
import cronSettingsRoute from "./routes/cron-settings";
import syndicationRoute from "./routes/syndication";
import followSettingsRoute from "./routes/follow-settings";
import mcpRoute from "./routes/mcp";
import authRoute from "./routes/auth";
import oauthRoute from "./routes/oauth";
import exploreRoute from "./routes/explore";
import { requireAdminAuth, type HonoAppEnv } from "./middleware/auth";
import { getAuthenticatedAgent, getPublicAgent } from "./lib/bsky-session";
import { refreshFeedStatsCache, runPostTagsBackfill } from "./lib/d1-metrics";
import { dispatchCronTick } from "./cron";
import { runIndexer } from "./lib/indexer";
import { runJetstreamIndexer } from "./lib/jetstream";
import { precomputeFeedRankings } from "./lib/feed-ranking";
import { runAutoUnfollow } from "./lib/auto-unfollow";
import { runScheduledUnfollow } from "./lib/scheduled-unfollow";
import { runAutoFollow } from "./lib/auto-follow";
import { runScheduledFollow } from "./lib/scheduled-follow";

export interface Env {
  DB: D1Database;
  FEEDGEN_HOSTNAME: string;
  FEEDGEN_PUBLISHER_DID: string;
  BLUESKY_HANDLE: string;
  BLUESKY_APP_PASSWORD: string;
  ADMIN_API_KEY?: string;
  TOKEN_ENCRYPTION_KEY?: string;
}

const app = new Hono<HonoAppEnv>();

app.use(
  "*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "X-API-Key", "Mcp-Session-Id"],
    exposeHeaders: ["Mcp-Session-Id"],
  }),
);

// Guard administrative & workspace routes when ADMIN_API_KEY secret or multi-tenant accounts are configured
app.use("/api/*", requireAdminAuth);
app.use("/mcp", requireAdminAuth);

app.get("/api/healthz", (c) => c.json({ status: "ok", runtime: "cloudflare-workers", version: "3.0.0" }));

app.get("/api/auth/status", async (c) => {
  let multiTenantUsers = 0;
  try {
    const row = await c.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM tenants WHERE password_hash IS NOT NULL",
    ).first<{ cnt: number }>();
    multiTenantUsers = Number(row?.cnt ?? 0);
  } catch {
    // tenants table not migrated yet
  }
  const adminKeyConfigured = Boolean(c.env.ADMIN_API_KEY?.trim());
  return c.json({
    authRequired: adminKeyConfigured || multiTenantUsers > 0,
    adminKeyConfigured,
    multiTenant: true,
    registeredUsers: multiTenantUsers,
  });
});

app.post("/api/auth/verify", (c) =>
  c.json({
    ok: true,
    authenticated: true,
    authRequired: Boolean(c.env.ADMIN_API_KEY?.trim()),
  }),
);

// Migration endpoint — idempotent table, column & index setup
app.post("/api/admin/migrate", async (c) => {
  try {
    const db = c.env.DB;
    await db.prepare("CREATE TABLE IF NOT EXISTS follower_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, followers_count INTEGER NOT NULL, follows_count INTEGER NOT NULL, posts_count INTEGER NOT NULL, recorded_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    const tableInfo = await db.prepare("PRAGMA table_info(scheduled_posts)").all();
    const cols = (tableInfo.results as Array<{ name: string }>).map(r => r.name);
    if (cols.includes("thread_posts") || cols.includes("posted_at")) {
      await db.prepare("DROP TABLE scheduled_posts").run();
    }
    await db.prepare("CREATE TABLE IF NOT EXISTS scheduled_posts (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, thread_parts TEXT, is_thread INTEGER NOT NULL DEFAULT 0, scheduled_at TEXT NOT NULL, sent_at TEXT, status TEXT NOT NULL DEFAULT 'pending', error_message TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS cron_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS syndication_platforms (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, label TEXT NOT NULL, config_json TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS syndication_log (id INTEGER PRIMARY KEY AUTOINCREMENT, post_uri TEXT NOT NULL, platform_id INTEGER NOT NULL DEFAULT 0, platform TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', external_id TEXT, error TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS amplification_queue (id INTEGER PRIMARY KEY AUTOINCREMENT, post_uri TEXT NOT NULL, post_cid TEXT NOT NULL, post_text TEXT NOT NULL DEFAULT '', amplify_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', done_at TEXT, error TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS auto_unfollow_log (id INTEGER PRIMARY KEY AUTOINCREMENT, did TEXT NOT NULL, handle TEXT NOT NULL DEFAULT '', unfollowed_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_unfollow_log_unfollowed_at ON auto_unfollow_log (unfollowed_at DESC)").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS unfollow_scheduled_queue (id INTEGER PRIMARY KEY AUTOINCREMENT, did TEXT NOT NULL UNIQUE, follow_uri TEXT, status TEXT NOT NULL DEFAULT 'pending', queued_at TEXT NOT NULL DEFAULT (datetime('now')), processed_at TEXT)").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS auto_follow_queue (id INTEGER PRIMARY KEY AUTOINCREMENT, did TEXT NOT NULL UNIQUE, handle TEXT NOT NULL DEFAULT '', followers_count INTEGER NOT NULL DEFAULT 0, market TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', queued_at TEXT NOT NULL DEFAULT (datetime('now')), processed_at TEXT)").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS auto_follow_log (id INTEGER PRIMARY KEY AUTOINCREMENT, did TEXT NOT NULL UNIQUE, handle TEXT NOT NULL DEFAULT '', followers_count INTEGER NOT NULL DEFAULT 0, market TEXT NOT NULL DEFAULT '', followed_at TEXT NOT NULL DEFAULT (datetime('now')), follow_back_status TEXT NOT NULL DEFAULT 'pending', follow_back_checked_at TEXT, unfollow_queued_at TEXT)").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_follow_log_followed_at ON auto_follow_log (followed_at DESC)").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS authors (did TEXT PRIMARY KEY, needs_recalc INTEGER NOT NULL DEFAULT 0, recalc_attempts INTEGER NOT NULL DEFAULT 0, next_recalc_at TEXT NOT NULL DEFAULT (datetime('now')), last_scored_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS author_scores (did TEXT PRIMARY KEY REFERENCES authors(did) ON DELETE CASCADE, score INTEGER NOT NULL DEFAULT 0, post_count INTEGER NOT NULL DEFAULT 0, total_likes INTEGER NOT NULL DEFAULT 0, total_reposts INTEGER NOT NULL DEFAULT 0, total_replies INTEGER NOT NULL DEFAULT 0, formula_version TEXT NOT NULL DEFAULT 'v1', updated_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS feed_ranked_posts (id INTEGER PRIMARY KEY AUTOINCREMENT, feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE, post_uri TEXT NOT NULL REFERENCES indexed_posts(uri) ON DELETE CASCADE, rank INTEGER NOT NULL, final_score REAL NOT NULL DEFAULT 0, quality_score REAL NOT NULL DEFAULT 0, computed_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS feed_ranked_posts_feed_post_unique ON feed_ranked_posts (feed_id, post_uri)").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_feed_ranked_posts_feed_rank ON feed_ranked_posts (feed_id, rank)").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_feed_ranked_posts_post_uri ON feed_ranked_posts (post_uri)").run();

    // V2 & V3 optimization, multi-tenancy, OAuth 2.1, scoped MCP tokens & rule-engine columns
    const alterStatements = [
      "ALTER TABLE feeds ADD COLUMN avatar_url TEXT",
      "ALTER TABLE feeds ADD COLUMN ranking_mode TEXT NOT NULL DEFAULT 'balanced'",
      "ALTER TABLE feeds ADD COLUMN filter_config_json TEXT NOT NULL DEFAULT '{}'",
      "ALTER TABLE feeds ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default'",
      "ALTER TABLE keywords ADD COLUMN kind TEXT NOT NULL DEFAULT 'include'",
      "ALTER TABLE indexed_posts ADD COLUMN langs TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE indexed_posts ADD COLUMN has_media INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE indexed_posts ADD COLUMN has_alt_text INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE indexed_posts ADD COLUMN is_reply INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE indexed_posts ADD COLUMN link_domains TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE indexed_posts ADD COLUMN word_count INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE indexed_posts ADD COLUMN hashtag_count INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE indexed_posts ADD COLUMN root_uri TEXT",
      "ALTER TABLE feed_ranked_posts ADD COLUMN author_did TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE feed_ranked_posts ADD COLUMN score_breakdown_json TEXT",
      "ALTER TABLE scheduled_posts ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default'",
      "ALTER TABLE syndication_platforms ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default'",
    ];
    for (const stmt of alterStatements) {
      try {
        await db.prepare(stmt).run();
      } catch {
        // Column already exists
      }
    }

    await db.prepare("CREATE INDEX IF NOT EXISTS idx_indexed_posts_uri ON indexed_posts(uri)").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_indexed_posts_indexed_at ON indexed_posts(indexed_at DESC)").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_indexed_posts_author ON indexed_posts(author)").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_unfollow_queue_status ON unfollow_scheduled_queue(status, id)").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_follow_queue_status ON auto_follow_queue(status, id)").run();

    await db.prepare("CREATE TABLE IF NOT EXISTS post_tags (uri TEXT NOT NULL, tag TEXT NOT NULL, indexed_at TEXT NOT NULL, PRIMARY KEY (uri, tag)) WITHOUT ROWID").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_post_tags_tag_indexed ON post_tags(tag, indexed_at DESC)").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS feed_stats_cache (feed_id INTEGER PRIMARY KEY, record_name TEXT NOT NULL, post_count INTEGER NOT NULL DEFAULT 0, posts_last_1h INTEGER NOT NULL DEFAULT 0, posts_last_24h INTEGER NOT NULL DEFAULT 0, last_indexed_at TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS feed_interactions (id INTEGER PRIMARY KEY AUTOINCREMENT, feed_uri TEXT NOT NULL, item_uri TEXT NOT NULL, event TEXT NOT NULL, feed_context TEXT, req_id TEXT, actor_did TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_feed_interactions_feed ON feed_interactions(feed_uri, created_at DESC)").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_feed_interactions_item ON feed_interactions(item_uri)").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS d1_budget_daily (day TEXT PRIMARY KEY, rows_read INTEGER NOT NULL DEFAULT 0, rows_written INTEGER NOT NULL DEFAULT 0, queries INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (datetime('now')))").run();

    // V3 Multi-Tenant Auth, Scoped MCP API Tokens, OAuth 2.1 & VIP Whitelist tables
    await db.prepare("CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, email TEXT UNIQUE, display_name TEXT NOT NULL DEFAULT 'Workspace Owner', password_hash TEXT, bsky_handle TEXT, bsky_did TEXT, bsky_app_password_enc TEXT, role TEXT NOT NULL DEFAULT 'user', plan TEXT NOT NULL DEFAULT 'free', is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    try {
      await db.prepare("ALTER TABLE tenants ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1").run();
    } catch { /* column exists */ }
    await db.prepare("INSERT OR IGNORE INTO tenants (id, slug, email, display_name, bsky_handle, bsky_did, role, plan, is_active) VALUES ('default', 'owner', 'owner@feedforge.local', 'Workspace Owner', ?, ?, 'owner', 'pro', 1)").bind(c.env.BLUESKY_HANDLE || null, c.env.FEEDGEN_PUBLISHER_DID || null).run();
    await db.prepare("CREATE TABLE IF NOT EXISTS user_sessions (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, user_agent TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions(expires_at)").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS api_tokens (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, name TEXT NOT NULL, token_prefix TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, scopes_json TEXT NOT NULL DEFAULT '[\"feeds:read\",\"mcp:use\"]', last_used_at TEXT, expires_at TEXT, revoked_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_api_tokens_tenant ON api_tokens(tenant_id, created_at DESC)").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS oauth_clients (client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL, redirect_uris_json TEXT NOT NULL, grant_types_json TEXT NOT NULL DEFAULT '[\"authorization_code\",\"refresh_token\"]', token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none', created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS oauth_codes (code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, redirect_uri TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'feeds:read feeds:write mcp:use', resource TEXT, code_challenge TEXT NOT NULL, code_challenge_method TEXT NOT NULL DEFAULT 'S256', expires_at TEXT NOT NULL, consumed_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS auto_unfollow_whitelist (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL DEFAULT 'default', did TEXT NOT NULL, handle TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE(tenant_id, did))").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_feeds_tenant ON feeds(tenant_id, is_active)").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_scheduled_posts_tenant ON scheduled_posts(tenant_id, scheduled_at)").run();

    // Heal any SQLite DQS literal column strings & spoofed future timestamps (e.g. year 3002 spam)
    await db.prepare("UPDATE feeds SET ranking_mode = 'balanced' WHERE ranking_mode = 'ranking_mode' OR ranking_mode IS NULL OR ranking_mode = ''").run();
    await db.prepare("UPDATE feeds SET filter_config_json = '{}' WHERE filter_config_json = 'filter_config_json' OR filter_config_json IS NULL OR filter_config_json = ''").run();
    await db.prepare("UPDATE indexed_posts SET indexed_at = datetime('now', '-7 days') WHERE indexed_at > datetime('now', '+1 day')").run().catch(() => {});
    await db.prepare("UPDATE post_tags SET indexed_at = datetime('now', '-7 days') WHERE indexed_at > datetime('now', '+1 day')").run().catch(() => {});
    await db.prepare("DELETE FROM feed_ranked_posts WHERE post_uri IN (SELECT uri FROM indexed_posts WHERE indexed_at <= datetime('now', '-6 days') AND id > 0)").run().catch(() => {});

    const backfill = await runPostTagsBackfill(c.env, 500);
    await refreshFeedStatsCache(c.env);

    return c.json({ ok: true, message: "Migration V3 applied successfully", backfill });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ ok: false, error: message }, 500);
  }
});

app.get("/api/config/status", (c) =>
  c.json({
    FEEDGEN_HOSTNAME: Boolean(c.env.FEEDGEN_HOSTNAME),
    FEEDGEN_PUBLISHER_DID: Boolean(c.env.FEEDGEN_PUBLISHER_DID),
    BLUESKY_HANDLE: Boolean(c.env.BLUESKY_HANDLE),
    BLUESKY_APP_PASSWORD: Boolean(c.env.BLUESKY_APP_PASSWORD),
    ADMIN_API_KEY: Boolean(c.env.ADMIN_API_KEY?.trim()),
    DATABASE_URL: true,
    hostname: c.env.FEEDGEN_HOSTNAME || null,
    publisherDid: c.env.FEEDGEN_PUBLISHER_DID || null,
    handle: c.env.BLUESKY_HANDLE || null,
  }),
);

app.post("/api/admin/test-connection", async (c) => {
  const start = Date.now();
  const report: Record<string, unknown> = {
    db: false,
    publicApi: false,
    blueskyAuth: false,
    handle: c.env.BLUESKY_HANDLE || null,
    did: c.env.FEEDGEN_PUBLISHER_DID || null,
    hostname: c.env.FEEDGEN_HOSTNAME || null,
  };

  try {
    await c.env.DB.prepare("SELECT 1 AS ok").first();
    report.db = true;
  } catch (err) {
    report.dbError = err instanceof Error ? err.message : String(err);
  }

  try {
    const pub = getPublicAgent();
    if (c.env.BLUESKY_HANDLE) {
      const profile = await pub.getProfile({ actor: c.env.BLUESKY_HANDLE });
      report.resolvedDid = profile.data.did;
    }
    report.publicApi = true;
  } catch (err) {
    report.publicApiError = err instanceof Error ? err.message : String(err);
  }

  if (c.env.BLUESKY_HANDLE && c.env.BLUESKY_APP_PASSWORD) {
    try {
      const agent = await getAuthenticatedAgent(c.env, false);
      report.blueskyAuth = Boolean(agent.session?.did);
      report.sessionDid = agent.session?.did ?? null;
    } catch (err) {
      report.blueskyAuthError = err instanceof Error ? err.message : String(err);
    }
  }

  return c.json({
    ok: Boolean(report.db && report.publicApi),
    latencyMs: Date.now() - start,
    ...report,
  });
});

app.post("/api/admin/backfill-post-tags", async (c) => {
  try {
    const result = await runPostTagsBackfill(c.env, 800);
    await refreshFeedStatsCache(c.env);
    return c.json({ ok: true, ...result });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

app.post("/api/admin/cron-tick", async (c) => {
  try {
    const res = await dispatchCronTick(c.env);
    return c.json({ ok: true, ...res });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// Firehose status stub — CF Worker indexes via scheduled cron, not WebSocket
app.get("/api/firehose/status", (c) =>
  c.json({
    connected: false,
    mode: "cron",
    reconnectCount: 0,
    postsIndexedTotal: 0,
    message: "Indexing runs every 3 minutes via Cloudflare scheduled cron",
  }),
);

// Debug — test full search+insert pipeline for one feed and one keyword
app.get("/api/admin/debug-index-feed", async (c) => {
  const feedId = parseInt(c.req.query("feedId") ?? "4", 10);
  const keyword = c.req.query("keyword") ?? "ai";
  try {
    const { createDb: mkDb, feedsTable: ft, indexedPostsTable: ipt } = await import("./db");
    const db = mkDb(c.env.DB);
    const { eq, sql: drizzleSql, count: cnt } = await import("drizzle-orm");

    const [feed] = await db.select().from(ft).where(eq(ft.id, feedId));
    if (!feed) return c.json({ error: `feed ${feedId} not found` }, 404);

    const { AtpAgent } = await import("@atproto/api");
    const agent = new AtpAgent({ service: "https://bsky.social" });
    await agent.login({ identifier: c.env.BLUESKY_HANDLE, password: c.env.BLUESKY_APP_PASSWORD });

    const result = await agent.app.bsky.feed.searchPosts({ q: keyword, limit: 5, sort: "latest" });
    const posts = result.data.posts;
    const algoTag = feed.recordName;
    const insertResults: string[] = [];

    for (const post of posts) {
      try {
        await db.insert(ipt).values({
          uri: post.uri, cid: post.cid, author: post.author.did,
          text: (post.record as { text?: string }).text ?? "",
          algoTags: algoTag, indexedAt: new Date().toISOString(),
          likes: post.likeCount ?? 0, reposts: post.repostCount ?? 0,
          replies: post.replyCount ?? 0, quotes: post.quoteCount ?? 0,
        }).onConflictDoUpdate({
          target: ipt.uri,
          set: {
            algoTags: drizzleSql`CASE WHEN instr(',' || algo_tags || ',', ',' || ${algoTag} || ',') > 0 THEN algo_tags ELSE algo_tags || ',' || ${algoTag} END`,
            likes: post.likeCount ?? 0,
          },
        });
        insertResults.push(`OK: ${post.uri.slice(-16)}`);
      } catch (e) {
        insertResults.push(`ERR: ${post.uri.slice(-16)}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    const [{ count: postCount }] = await db.select({ count: cnt() }).from(ipt)
      .where(drizzleSql`instr(',' || ${ipt.algoTags} || ',', ',' || ${algoTag} || ',') > 0`);

    return c.json({ feed: feed.recordName, keyword, postsFound: posts.length, insertResults, postCountAfter: postCount });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// One-off cleanup — dedupes any algo_tags rows already corrupted with repeats
// e.g. "tech,tech,startups" → "tech,startups". Safe to run multiple times.
app.post("/api/admin/dedup-tags", async (c) => {
  try {
    const rows = await c.env.DB.prepare(
      "SELECT uri, algo_tags FROM indexed_posts WHERE algo_tags LIKE '%,%'"
    ).all<{ uri: string; algo_tags: string }>();

    let fixed = 0;
    const stmts: D1PreparedStatement[] = [];

    for (const row of rows.results) {
      const tags = row.algo_tags.split(",").map((t) => t.trim()).filter(Boolean);
      const deduped = [...new Set(tags)].join(",");
      if (deduped !== row.algo_tags) {
        stmts.push(
          c.env.DB.prepare("UPDATE indexed_posts SET algo_tags = ? WHERE uri = ?")
            .bind(deduped, row.uri)
        );
        fixed++;
      }
    }

    if (stmts.length > 0) {
      // Batch in groups of 100 to stay within D1 batch limits
      for (let i = 0; i < stmts.length; i += 100) {
        await c.env.DB.batch(stmts.slice(i, i + 100));
      }
    }

    return c.json({
      ok: true,
      scanned: rows.results.length,
      fixed,
      message: `Deduped ${fixed} rows out of ${rows.results.length} scanned`,
    });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// Debug — inspect what auto-follow discovery would find without actually queuing
app.get("/api/admin/debug-auto-follow", async (c) => {
  const keyword = c.req.query("keyword") ?? "python";
  try {
    const { AtpAgent } = await import("@atproto/api");
    const agent = new AtpAgent({ service: "https://bsky.social" });
    await agent.login({ identifier: c.env.BLUESKY_HANDLE, password: c.env.BLUESKY_APP_PASSWORD });

    const logRows = await c.env.DB.prepare(
      "SELECT COUNT(*) as cnt FROM auto_follow_log WHERE follow_back_status IN ('pending','followed')"
    ).first<{ cnt: number }>();
    const qRows = await c.env.DB.prepare(
      "SELECT COUNT(*) as cnt FROM auto_follow_queue WHERE status IN ('pending','processing','done')"
    ).first<{ cnt: number }>();
    const logCount = Number(logRows?.cnt ?? 0);
    const queueCount = Number(qRows?.cnt ?? 0);

    const result = await agent.app.bsky.feed.searchPosts({ q: keyword, limit: 100, sort: "latest" });

    const alreadyLogged = new Set<string>();
    const logDids = await c.env.DB.prepare(
      "SELECT did FROM auto_follow_log WHERE follow_back_status IN ('pending','followed')"
    ).all<{ did: string }>();
    for (const r of logDids.results) alreadyLogged.add(r.did);

    let total = 0, filtered_log = 0, passed = 0;
    const passedSamples: Array<{ handle: string; did: string }> = [];
    const rawSamples: Array<{ handle: string; followersCount: number | undefined; postsCount: number | undefined }> = [];
    for (const post of result.data.posts) {
      total++;
      const author = post.author;
      if (rawSamples.length < 10) rawSamples.push({ handle: author.handle, followersCount: author.followersCount as number | undefined, postsCount: author.postsCount as number | undefined });
      if (alreadyLogged.has(author.did)) { filtered_log++; continue; }
      passed++;
      if (passedSamples.length < 5) passedSamples.push({ handle: author.handle, did: author.did });
    }

    return c.json({ keyword, logCount, queueCount, total, filtered_log, passed, passedSamples, rawSamples, note: "All quality filters (followers/posts) applied at follow-time via getProfile()" });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// Manual trigger — runs feed ranking immediately (separate from indexer to avoid cron timeout)
app.post("/api/admin/trigger-rank", async (c) => {
  const start = Date.now();
  try {
    await precomputeFeedRankings(c.env);
    const elapsed = Math.round((Date.now() - start) / 1000);
    return c.json({ ok: true, message: `Feed ranking completed in ${elapsed}s` });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ ok: false, error: message }, 500);
  }
});

// Manual trigger — bypasses the interval gate; scans following/followers, queues
// non-followers-back, then starts draining the queue. Uses waitUntil so we
// return immediately and the CF worker keeps running in the background.
app.post("/api/admin/trigger-scan", async (c) => {
  c.executionCtx.waitUntil(
    (async () => {
      try {
        await runAutoUnfollow(c.env, { force: true });
        await runScheduledUnfollow(c.env);
        console.log("[trigger-scan] Completed");
      } catch (err) {
        console.error("[trigger-scan] Error:", err instanceof Error ? err.message : String(err));
      }
    })(),
  );
  return c.json({ ok: true, message: "Scan started — queue status will update within seconds" });
});

// Drain-only trigger — processes the next batch from the existing queue without
// running a new scan. Faster than trigger-scan when the queue already has items.
// Cron handles automatic drain every 3 min; this is for immediate manual relief.
app.post("/api/admin/drain-queue", async (c) => {
  const countParam = c.req.query("count");
  // Hard-cap the per-invocation batch to what a single CF Free-tier worker can
  // finish inside the 50-subrequest budget (~7 setup + N deleteFollow + 1 batch
  // status write). Anything larger blows the budget, breaks the loop early, and
  // skips the status write so the queue never drops. Callers that want to drain
  // more must send multiple sequential calls (the dashboard's drainNow does this).
  const SAFE_MAX = 35;
  const batchOverride = countParam ? Math.min(parseInt(countParam, 10) || 20, SAFE_MAX) : undefined;
  c.executionCtx.waitUntil(
    (async () => {
      try {
        const result = await runScheduledUnfollow(c.env, batchOverride);
        console.log("[drain-queue] Completed, drained:", result.drained, "rateLimited:", result.rateLimited);
      } catch (err) {
        console.error("[drain-queue] Error:", err instanceof Error ? err.message : String(err));
      }
    })(),
  );
  const msg = batchOverride && batchOverride > 20
    ? `Drain started — processing up to ${batchOverride} unfollows now`
    : "Drain started — processing next batch from queue now";
  return c.json({ ok: true, message: msg });
});

// Manual trigger — runs auto-follow discovery + drains the follow queue immediately
app.post("/api/admin/trigger-follow", async (c) => {
  c.executionCtx.waitUntil(
    (async () => {
      try {
        await runAutoFollow(c.env, { force: true });
        await runScheduledFollow(c.env);
        console.log("[trigger-follow] Completed");
      } catch (err) {
        console.error("[trigger-follow] Error:", err instanceof Error ? err.message : String(err));
      }
    })(),
  );
  return c.json({ ok: true, message: "Auto-follow discovery + drain started — queue status will update within seconds" });
});

// Manual retry — re-queues all failed unfollow items as pending so the next cron picks them up
app.post("/api/admin/retry-failed-unfollows", async (c) => {
  try {
    const result = await c.env.DB.prepare(
      `UPDATE unfollow_scheduled_queue SET status = 'pending', processed_at = NULL, queued_at = datetime('now')
       WHERE status = 'failed'`,
    ).run();
    const retried = (result.meta as { changes?: number })?.changes ?? 0;
    c.executionCtx.waitUntil(runScheduledUnfollow(c.env));
    return c.json({ ok: true, retried, message: `${retried} failed items re-queued as pending. First batch draining now.` });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// Reset Jetstream cursor — clears the stored cursor so the next cron tick
// reconnects from "now" instead of the stalled backlog position.
app.post("/api/admin/reset-jetstream", async (c) => {
  try {
    await c.env.DB.prepare(
      "DELETE FROM cron_settings WHERE key IN ('jetstream_cursor','jetstream_last_run')"
    ).run();
    return c.json({ ok: true, message: "Jetstream cursor cleared — next cron tick will reconnect from live feed" });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// Manual trigger — indexes ALL feeds (bypasses stagger) + runs Jetstream pass
app.post("/api/admin/trigger-index", async (c) => {
  c.executionCtx.waitUntil(
    Promise.allSettled([
      runJetstreamIndexer(c.env)
        .then((r) => console.log(`[trigger-index] Jetstream: ${r.indexed} indexed from ${r.events} events`))
        .catch((err) => console.error("[trigger-index] Jetstream error:", err instanceof Error ? err.message : String(err))),
      runIndexer(c.env, { maxFeeds: Infinity })
        .then((results) => {
          const total = results.reduce((s, r) => s + r.indexed, 0);
          console.log(`[trigger-index] Search: ${total} posts across ${results.length} feeds`);
        })
        .catch((err) => console.error("[trigger-index] Search error:", err instanceof Error ? err.message : String(err))),
    ]),
  );
  return c.json({
    ok: true,
    message: "Full index started (Jetstream + all feeds) — counts update in ~30s",
  });
});

app.route("/api", feedsRoute);
app.route("/api", postsRoute);
app.route("/api", statsRoute);
app.route("/api", analyticsRoute);
app.route("/api", audienceRoute);
app.route("/api", composeRoute);
app.route("/api", notificationsRoute);
app.route("/api", cronSettingsRoute);
app.route("/api", syndicationRoute);
app.route("/api", followSettingsRoute);
app.route("/api", authRoute);
app.route("/api", exploreRoute);
app.route("/", xrpcRoute);
app.route("/", mcpRoute);
app.route("/", oauthRoute);

// ── Cron health endpoint ──────────────────────────────────────────────────────
// Exposes last cron tick time and scan-in-progress state so the dashboard can
// detect stalled crons (missed ticks) and surface a recovery warning to the user.
app.get("/api/admin/cron-health", async (c) => {
  try {
    const rows = await c.env.DB.prepare(
      `SELECT key, value FROM cron_settings WHERE key IN (
        'last_cron_tick','cron_last_slot','auto_unfollow_scan_cursor','auto_unfollow_last_run',
        'auto_unfollow_scan_pages_done','jetstream_cursor','jetstream_last_indexed',
        'jetstream_last_events','jetstream_last_run','jetstream_last_followers',
        'jetstream_do_last_ping','post_tags_backfill_cursor'
      )`
    ).all<{ key: string; value: string }>();

    const kv: Record<string, string> = {};
    for (const r of rows.results) kv[r.key] = r.value;

    const lastTick = kv["last_cron_tick"] ?? null;
    const isHealthy = lastTick
      ? Date.now() - new Date(lastTick).getTime() < 6 * 60 * 1000
      : false;

    const jetstreamCursorUs = kv["jetstream_cursor"] ? Number(kv["jetstream_cursor"]) : null;
    const jetstreamCursorMs = jetstreamCursorUs ? Math.round(jetstreamCursorUs / 1_000) : null;
    const jetstreamLagSeconds = jetstreamCursorMs
      ? Math.round((Date.now() - jetstreamCursorMs) / 1_000)
      : null;

    const lastJetstreamRun = kv["jetstream_last_run"] ?? null;
    const lastEvents = parseInt(kv["jetstream_last_events"] ?? "0", 10) || 0;

    const stalled = lastJetstreamRun
      ? Date.now() - new Date(lastJetstreamRun).getTime() > 10 * 60 * 1000
      : true;

    const cappedAtMaxEvents = lastEvents >= 10_000;

    return c.json({
      ok: true,
      active: !stalled,
      lastCronTick: lastTick,
      lastSlot: kv["cron_last_slot"] ?? null,
      backfillCursor: kv["post_tags_backfill_cursor"] ?? null,
      isHealthy,
      scanInProgress: (kv["auto_unfollow_scan_cursor"] ?? "") !== "",
      scanPagesDone: parseInt(kv["auto_unfollow_scan_pages_done"] ?? "0", 10) || 0,
      lastScanCompleted: kv["auto_unfollow_last_run"] ?? null,
      jetstream: {
        lastRun: lastJetstreamRun,
        lastIndexed: parseInt(kv["jetstream_last_indexed"] ?? "0", 10) || 0,
        lastEvents,
        cursorMs: jetstreamCursorMs,
        lagSeconds: jetstreamLagSeconds,
        stalled,
        cappedAtMaxEvents,
        lastFollowers: parseInt(kv["jetstream_last_followers"] ?? "0", 10) || 0,
        doConnected: false,
        doLastPing: kv["jetstream_do_last_ping"] ?? null,
      },
    });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// Scheduled handler removed — all cron jobs now live in the feedforge-cron
// worker (src/cron.ts / wrangler.cron.toml) so Smart Placement can be applied
// only to the write-heavy D1 work without anchoring the read path.
export default { fetch: app.fetch };
