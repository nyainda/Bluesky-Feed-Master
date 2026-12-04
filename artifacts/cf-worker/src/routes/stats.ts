import { Hono } from "hono";
import { eq, sql } from "drizzle-orm";
import { createDb, feedsTable } from "../db";
import { getD1BudgetHistory, getFeedStatsCached, recordD1Meta } from "../lib/d1-metrics";
import type { Env } from "../index";

const route = new Hono<{ Bindings: Env }>();

async function computeOverview(env: Env) {
  const db = createDb(env.DB);
  const [feeds, statsList] = await Promise.all([
    db.select({ id: feedsTable.id, isActive: feedsTable.isActive }).from(feedsTable),
    getFeedStatsCached(env),
  ]);

  const totalFeeds = feeds.length;
  const activeFeeds = feeds.filter((f) => f.isActive).length;

  // Bounded index range query for 24h / 1h counts + fast total from sqlite/table or cached sum
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const since1h = new Date(Date.now() - 60 * 60 * 1000).toISOString();

  const [windowRes, countRes] = await Promise.all([
    env.DB.prepare(
      `SELECT
         COUNT(*) AS posts_24h,
         SUM(CASE WHEN indexed_at >= ? THEN 1 ELSE 0 END) AS posts_1h
       FROM indexed_posts
       WHERE indexed_at >= ?`,
    )
      .bind(since1h, since24h)
      .first<{ posts_24h: number; posts_1h: number }>(),
    env.DB.prepare(
      `SELECT COALESCE(MAX(id), 0) AS approx_max_id FROM indexed_posts`,
    ).first<{ approx_max_id: number }>(),
  ]);

  const cachedSum = statsList.reduce((s, f) => s + f.postCount, 0);
  const totalPosts = cachedSum > 0 ? cachedSum : Number(countRes?.approx_max_id ?? 0);

  return {
    totalFeeds,
    activeFeeds,
    totalPosts,
    postsLast24h: Number(windowRes?.posts_24h ?? 0),
    postsLast1h: Number(windowRes?.posts_1h ?? 0),
    firehoseConnected: false,
    indexerMode: "cron",
    cronSchedule: "*/3 * * * *",
    uptime: 0,
  };
}

route.get("/stats/overview", async (c) => {
  const overview = await computeOverview(c.env);
  c.header("Cache-Control", "private, max-age=15");
  return c.json(overview);
});

route.get("/stats/firehose", async (c) => {
  const row = await c.env.DB.prepare(
    "SELECT value FROM cron_settings WHERE key = 'jetstream_last_indexed'",
  )
    .first<{ value: string }>()
    .catch(() => null);
  const lastRunRow = await c.env.DB.prepare(
    "SELECT value FROM cron_settings WHERE key = 'jetstream_last_run'",
  )
    .first<{ value: string }>()
    .catch(() => null);

  return c.json({
    connected: false,
    endpoint: "wss://jetstream2.us-east.bsky.network/subscribe",
    indexerMode: "cron",
    cronSchedule: "*/3 * * * *",
    reconnectCount: 0,
    lastEventAt: lastRunRow?.value ?? null,
    postsIndexedTotal: parseInt(row?.value ?? "0", 10) || 0,
    message: "Posts indexed via Cloudflare Workers single-cron Jetstream bursts",
  });
});

/**
 * Consolidated layout pulse — replaces 4 separate 5s/10s/15s polling endpoints
 * with ONE lightweight cached read.
 */
route.get("/stats/pulse", async (c) => {
  const [overview, budget, cronRows] = await Promise.all([
    computeOverview(c.env),
    getD1BudgetHistory(c.env, 1),
    c.env.DB.prepare(
      `SELECT key, value FROM cron_settings WHERE key IN (
        'last_cron_tick','cron_last_slot','jetstream_last_run','jetstream_last_indexed','jetstream_last_events','jetstream_cursor'
      )`,
    ).all<{ key: string; value: string }>(),
  ]);

  const kv: Record<string, string> = {};
  for (const r of cronRows.results ?? []) kv[r.key] = r.value;

  const lastTick = kv["last_cron_tick"] ?? null;
  const lastJetstreamRun = kv["jetstream_last_run"] ?? null;
  const isHealthy = lastTick ? Date.now() - new Date(lastTick).getTime() < 8 * 60 * 1000 : false;
  const active = lastJetstreamRun
    ? Date.now() - new Date(lastJetstreamRun).getTime() <= 10 * 60 * 1000
    : false;
  const jetstreamCursorUs = kv["jetstream_cursor"] ? Number(kv["jetstream_cursor"]) : null;
  const lagSeconds = jetstreamCursorUs
    ? Math.max(0, Math.round((Date.now() - jetstreamCursorUs / 1_000) / 1_000))
    : null;

  c.header("Cache-Control", "private, max-age=15");
  return c.json({
    ok: true,
    unreadCount: 0,
    overview,
    budget: budget.today,
    limits: budget.limits,
    cron: {
      active,
      isHealthy,
      lastCronTick: lastTick,
      lastSlot: kv["cron_last_slot"] ?? null,
      jetstreamLastRun: lastJetstreamRun,
      jetstreamLastIndexed: parseInt(kv["jetstream_last_indexed"] ?? "0", 10) || 0,
      jetstreamLastEvents: parseInt(kv["jetstream_last_events"] ?? "0", 10) || 0,
      lagSeconds,
    },
  });
});

route.get("/stats/budget", async (c) => {
  const days = Math.min(30, Math.max(1, parseInt(c.req.query("days") || "14", 10) || 14));
  const [budget, backfillRow, errRows] = await Promise.all([
    getD1BudgetHistory(c.env, days),
    c.env.DB.prepare("SELECT value FROM cron_settings WHERE key = 'post_tags_backfill_cursor'")
      .first<{ value: string }>()
      .catch(() => null),
    c.env.DB.prepare(
      "SELECT key, value FROM cron_settings WHERE key LIKE 'last_job_error_%' ORDER BY updated_at DESC LIMIT 10",
    )
      .all<{ key: string; value: string }>()
      .catch(() => ({ results: [] as { key: string; value: string }[] })),
  ]);

  return c.json({
    ...budget,
    postTagsBackfill: backfillRow?.value ?? "pending",
    recentJobErrors: (errRows.results ?? []).map((r) => ({
      job: r.key.replace("last_job_error_", ""),
      detail: r.value,
    })),
  });
});

route.get("/stats/recent-activity", async (c) => {
  const db = createDb(c.env.DB);
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const rows = await db.all<{ hour: string; count: number }>(sql`
    SELECT
      strftime('%Y-%m-%dT%H:00:00', indexed_at) AS hour,
      COUNT(*) AS count
    FROM indexed_posts
    WHERE indexed_at >= ${since24h}
    GROUP BY strftime('%Y-%m-%dT%H:00:00', indexed_at)
    ORDER BY hour ASC
  `);

  c.header("Cache-Control", "private, max-age=30");
  return c.json(rows);
});

route.get("/stats/top-feeds", async (c) => {
  const db = createDb(c.env.DB);
  const [feeds, statsList] = await Promise.all([
    db.select().from(feedsTable),
    getFeedStatsCached(c.env),
  ]);
  const statsMap = new Map(statsList.map((s) => [s.feedId, s]));

  const ranked = feeds
    .map((feed) => ({
      feedId: feed.id,
      recordName: feed.recordName,
      displayName: feed.displayName,
      postCount: statsMap.get(feed.id)?.postCount ?? 0,
    }))
    .sort((a, b) => b.postCount - a.postCount);

  c.header("Cache-Control", "private, max-age=30");
  return c.json(ranked);
});

route.get("/stats/top-posts", async (c) => {
  const db = createDb(c.env.DB);
  const feedId = c.req.query("feedId") ? parseInt(c.req.query("feedId")!, 10) : null;
  const limit = Math.min(parseInt(c.req.query("limit") || "20", 10) || 20, 50);
  const sortBy = c.req.query("sortBy") || "total";

  try {
    let recordName: string | null = null;
    if (feedId && !isNaN(feedId)) {
      const [feed] = await db.select().from(feedsTable).where(eq(feedsTable.id, feedId));
      if (!feed) return c.json({ error: "Feed not found" }, 404);
      recordName = feed.recordName;
    }

    const orderCol =
      sortBy === "likes"
        ? "p.likes DESC"
        : sortBy === "reposts"
          ? "p.reposts DESC"
          : sortBy === "replies"
            ? "p.replies DESC"
            : "(p.likes + p.reposts + p.replies + p.quotes) DESC";

    // Scope scan to last 7 days using indexed_at / post_tags(tag, indexed_at)
    const since7d = new Date(Date.now() - 7 * 86_400_000).toISOString();

    const res = recordName
      ? await c.env.DB.prepare(
          `SELECT p.id, p.uri, p.cid, p.author, p.text, p.algo_tags, p.indexed_at,
                  p.likes, p.reposts, p.replies, p.quotes, p.engagement_synced_at
           FROM post_tags pt
           JOIN indexed_posts p ON p.uri = pt.uri
           WHERE pt.tag = ? AND pt.indexed_at >= ?
           ORDER BY ${orderCol}
           LIMIT ?`,
        )
          .bind(recordName, since7d, limit)
          .all<{
            id: number;
            uri: string;
            cid: string;
            author: string;
            text: string;
            algo_tags: string;
            indexed_at: string;
            likes: number;
            reposts: number;
            replies: number;
            quotes: number;
            engagement_synced_at: string | null;
          }>()
      : await c.env.DB.prepare(
          `SELECT p.id, p.uri, p.cid, p.author, p.text, p.algo_tags, p.indexed_at,
                  p.likes, p.reposts, p.replies, p.quotes, p.engagement_synced_at
           FROM indexed_posts p
           WHERE p.indexed_at >= ?
           ORDER BY ${orderCol}
           LIMIT ?`,
        )
          .bind(since7d, limit)
          .all<{
            id: number;
            uri: string;
            cid: string;
            author: string;
            text: string;
            algo_tags: string;
            indexed_at: string;
            likes: number;
            reposts: number;
            replies: number;
            quotes: number;
            engagement_synced_at: string | null;
          }>();

    await recordD1Meta(c.env, res.meta, 1);

    return c.json(
      (res.results ?? []).map((p) => ({
        id: p.id,
        uri: p.uri,
        cid: p.cid,
        author: p.author,
        text: p.text,
        algoTags: p.algo_tags,
        indexedAt: p.indexed_at,
        likes: p.likes,
        reposts: p.reposts,
        replies: p.replies,
        quotes: p.quotes,
        totalEngagement: p.likes + p.reposts + p.replies + p.quotes,
        engagementSyncedAt: p.engagement_synced_at,
      })),
    );
  } catch (err) {
    console.error("getTopPosts failed:", err);
    return c.json({ error: "Failed to fetch top posts" }, 500);
  }
});

route.get("/stats/feeds-freshness", async (c) => {
  const db = createDb(c.env.DB);
  const [feeds, statsList] = await Promise.all([
    db.select().from(feedsTable),
    getFeedStatsCached(c.env),
  ]);
  const statsMap = new Map(statsList.map((s) => [s.feedId, s]));

  c.header("Cache-Control", "private, max-age=30");
  return c.json(
    feeds.map((feed) => {
      const s = statsMap.get(feed.id);
      return {
        feedId: feed.id,
        recordName: feed.recordName,
        displayName: feed.displayName,
        isActive: feed.isActive,
        postCount: s?.postCount ?? 0,
        postsLast1h: s?.postsLast1h ?? 0,
        postsLast24h: s?.postsLast24h ?? 0,
        lastIndexedAt: s?.lastIndexedAt ?? null,
      };
    }),
  );
});

route.get("/stats/engagement-overview", async (c) => {
  const db = createDb(c.env.DB);
  const feedId = c.req.query("feedId") ? parseInt(c.req.query("feedId")!, 10) : null;

  try {
    let recordName: string | null = null;
    if (feedId && !isNaN(feedId)) {
      const [feed] = await db.select().from(feedsTable).where(eq(feedsTable.id, feedId));
      if (!feed) return c.json({ error: "Feed not found" }, 404);
      recordName = feed.recordName;
    }

    const since7d = new Date(Date.now() - 7 * 86_400_000).toISOString();

    const overview = recordName
      ? await c.env.DB.prepare(
          `SELECT
             COUNT(*) AS total_posts,
             COUNT(p.engagement_synced_at) AS synced_posts,
             COALESCE(SUM(p.likes), 0) AS total_likes,
             COALESCE(SUM(p.reposts), 0) AS total_reposts,
             COALESCE(SUM(p.replies), 0) AS total_replies,
             COALESCE(SUM(p.quotes), 0) AS total_quotes
           FROM post_tags pt
           JOIN indexed_posts p ON p.uri = pt.uri
           WHERE pt.tag = ? AND pt.indexed_at >= ?`,
        )
          .bind(recordName, since7d)
          .first<{
            total_posts: number;
            synced_posts: number;
            total_likes: number;
            total_reposts: number;
            total_replies: number;
            total_quotes: number;
          }>()
      : await c.env.DB.prepare(
          `SELECT
             COUNT(*) AS total_posts,
             COUNT(engagement_synced_at) AS synced_posts,
             COALESCE(SUM(likes), 0) AS total_likes,
             COALESCE(SUM(reposts), 0) AS total_reposts,
             COALESCE(SUM(replies), 0) AS total_replies,
             COALESCE(SUM(quotes), 0) AS total_quotes
           FROM indexed_posts
           WHERE indexed_at >= ?`,
        )
          .bind(since7d)
          .first<{
            total_posts: number;
            synced_posts: number;
            total_likes: number;
            total_reposts: number;
            total_replies: number;
            total_quotes: number;
          }>();

    const totalLikes = Number(overview?.total_likes ?? 0);
    const totalReposts = Number(overview?.total_reposts ?? 0);
    const totalReplies = Number(overview?.total_replies ?? 0);
    const totalQuotes = Number(overview?.total_quotes ?? 0);
    const totalEngagement = totalLikes + totalReposts + totalReplies + totalQuotes;
    const totalPosts = Number(overview?.total_posts ?? 0);
    const syncedPosts = Number(overview?.synced_posts ?? 0);
    const avgLikesPerPost =
      syncedPosts > 0 ? Math.round((totalLikes / syncedPosts) * 100) / 100 : 0;

    return c.json({
      totalPosts,
      syncedPosts,
      totalLikes,
      totalReposts,
      totalReplies,
      totalQuotes,
      totalEngagement,
      avgLikesPerPost,
      topPostUri: null,
    });
  } catch (err) {
    console.error("getEngagementOverview failed:", err);
    return c.json({ error: "Failed to fetch engagement overview" }, 500);
  }
});

export default route;
