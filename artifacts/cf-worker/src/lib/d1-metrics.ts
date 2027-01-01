import type { Env } from "../index";

export type FeedStatsRow = {
  feedId: number;
  recordName: string;
  postCount: number;
  postsLast1h: number;
  postsLast24h: number;
  lastIndexedAt: string | null;
  updatedAt: string;
};

/**
 * Record observed D1 rows_read / rows_written into `d1_budget_daily` for
 * real-time free-tier budget telemetry (5M reads/day, 100K writes/day).
 * Safe to call best-effort; ignores missing table errors pre-migration.
 */
export async function recordD1Meta(
  env: Env,
  meta: { rows_read?: number; rows_written?: number } | undefined,
  queryCount = 1,
): Promise<void> {
  if (!meta) return;
  const reads = Number(meta.rows_read ?? 0);
  const writes = Number(meta.rows_written ?? 0);
  if (reads === 0 && writes === 0) return;

  const day = new Date().toISOString().slice(0, 10);
  await env.DB.prepare(
    `INSERT INTO d1_budget_daily (day, rows_read, rows_written, queries, updated_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(day) DO UPDATE SET
       rows_read = rows_read + excluded.rows_read,
       rows_written = rows_written + excluded.rows_written,
       queries = queries + excluded.queries,
       updated_at = datetime('now')`,
  )
    .bind(day, reads, writes, queryCount)
    .run()
    .catch(() => {});
}

/**
 * Aggregate per-statement D1 metadata and write one budget telemetry row per batch.
 * This preserves the query count while avoiding one extra D1 write for every statement.
 */
export async function recordD1BatchMeta(
  env: Env,
  results: Array<{ meta?: { rows_read?: number; rows_written?: number } }>,
): Promise<void> {
  if (results.length === 0) return;
  let rowsRead = 0;
  let rowsWritten = 0;
  for (const result of results) {
    rowsRead += Number(result.meta?.rows_read ?? 0);
    rowsWritten += Number(result.meta?.rows_written ?? 0);
  }
  await recordD1Meta(env, { rows_read: rowsRead, rows_written: rowsWritten }, results.length);
}

export async function getD1BudgetHistory(env: Env, days = 14) {
  try {
    const res = await env.DB.prepare(
      `SELECT day, rows_read, rows_written, queries, updated_at
       FROM d1_budget_daily
       ORDER BY day DESC
       LIMIT ?`,
    )
      .bind(days)
      .all<{
        day: string;
        rows_read: number;
        rows_written: number;
        queries: number;
        updated_at: string;
      }>();

    const rows = (res.results ?? []).reverse();
    const todayStr = new Date().toISOString().slice(0, 10);
    const today = rows.find((r) => r.day === todayStr) ?? {
      day: todayStr,
      rows_read: 0,
      rows_written: 0,
      queries: 0,
      updated_at: new Date().toISOString(),
    };

    return {
      limits: {
        rowsReadPerDay: 5_000_000,
        rowsWrittenPerDay: 100_000,
        cronCpuMs: 10,
      },
      today: {
        day: today.day,
        rowsRead: Number(today.rows_read),
        rowsWritten: Number(today.rows_written),
        queries: Number(today.queries),
        readPct: Math.min(100, Math.round((Number(today.rows_read) / 5_000_000) * 1000) / 10),
        writePct: Math.min(100, Math.round((Number(today.rows_written) / 100_000) * 1000) / 10),
      },
      history: rows.map((r) => ({
        day: r.day,
        rowsRead: Number(r.rows_read),
        rowsWritten: Number(r.rows_written),
        queries: Number(r.queries),
      })),
    };
  } catch {
    const todayStr = new Date().toISOString().slice(0, 10);
    return {
      limits: { rowsReadPerDay: 5_000_000, rowsWrittenPerDay: 100_000, cronCpuMs: 10 },
      today: { day: todayStr, rowsRead: 0, rowsWritten: 0, queries: 0, readPct: 0, writePct: 0 },
      history: [],
    };
  }
}

/**
 * Computes and caches per-feed post counts & 1h/24h freshness using ONE grouped
 * query over the indexed `post_tags(tag, indexed_at)` table.
 * Eliminates N+1 full-table scans on /api/feeds, /api/stats/top-feeds, and /api/stats/feeds-freshness.
 */
export async function refreshFeedStatsCache(env: Env): Promise<FeedStatsRow[]> {
  const feedsRes = await env.DB.prepare(
    "SELECT id, record_name FROM feeds ORDER BY id ASC",
  ).all<{ id: number; record_name: string }>();
  const feeds = feedsRes.results ?? [];
  if (feeds.length === 0) return [];

  const since1h = new Date(Date.now() - 3_600_000).toISOString();
  const since24h = new Date(Date.now() - 86_400_000).toISOString();

  // Single grouped query using idx_post_tags_tag_indexed (index-only / range scan)
  let byTag = new Map<
    string,
    { postCount: number; postsLast1h: number; postsLast24h: number; lastIndexedAt: string | null }
  >();

  try {
    const statsRes = await env.DB.prepare(
      `SELECT
         tag,
         COUNT(*) AS post_count,
         SUM(CASE WHEN indexed_at >= ? THEN 1 ELSE 0 END) AS posts_last_1h,
         SUM(CASE WHEN indexed_at >= ? THEN 1 ELSE 0 END) AS posts_last_24h,
         MAX(indexed_at) AS last_indexed_at
       FROM post_tags
       GROUP BY tag`,
    )
      .bind(since1h, since24h)
      .all<{
        tag: string;
        post_count: number;
        posts_last_1h: number;
        posts_last_24h: number;
        last_indexed_at: string | null;
      }>();

    await recordD1Meta(env, statsRes.meta, 1);

    for (const r of statsRes.results ?? []) {
      byTag.set(r.tag, {
        postCount: Number(r.post_count ?? 0),
        postsLast1h: Number(r.posts_last_1h ?? 0),
        postsLast24h: Number(r.posts_last_24h ?? 0),
        lastIndexedAt: r.last_indexed_at ?? null,
      });
    }
  } catch {
    // post_tags table may not exist yet prior to migration
  }

  const nowIso = new Date().toISOString();
  const rows: FeedStatsRow[] = feeds.map((f) => {
    const s = byTag.get(f.record_name);
    return {
      feedId: f.id,
      recordName: f.record_name,
      postCount: s?.postCount ?? 0,
      postsLast1h: s?.postsLast1h ?? 0,
      postsLast24h: s?.postsLast24h ?? 0,
      lastIndexedAt: s?.lastIndexedAt ?? null,
      updatedAt: nowIso,
    };
  });

  // Upsert cache rows in one D1 batch
  try {
    const stmts = rows.map((r) =>
      env.DB.prepare(
        `INSERT INTO feed_stats_cache
           (feed_id, record_name, post_count, posts_last_1h, posts_last_24h, last_indexed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(feed_id) DO UPDATE SET
           record_name = excluded.record_name,
           post_count = excluded.post_count,
           posts_last_1h = excluded.posts_last_1h,
           posts_last_24h = excluded.posts_last_24h,
           last_indexed_at = excluded.last_indexed_at,
           updated_at = excluded.updated_at`,
      ).bind(
        r.feedId,
        r.recordName,
        r.postCount,
        r.postsLast1h,
        r.postsLast24h,
        r.lastIndexedAt,
        nowIso,
      ),
    );
    if (stmts.length > 0) {
      await env.DB.batch(stmts);
    }
  } catch {
    // Non-fatal if cache table missing pre-migration
  }

  return rows;
}

/**
 * Reads cached per-feed stats if fresher than `maxAgeMs` (default 2 minutes);
 * otherwise recomputes via `refreshFeedStatsCache()` in ONE grouped query.
 */
export async function getFeedStatsCached(
  env: Env,
  maxAgeMs = 120_000,
): Promise<FeedStatsRow[]> {
  try {
    const cached = await env.DB.prepare(
      `SELECT feed_id, record_name, post_count, posts_last_1h, posts_last_24h, last_indexed_at, updated_at
       FROM feed_stats_cache
       ORDER BY feed_id ASC`,
    ).all<{
      feed_id: number;
      record_name: string;
      post_count: number;
      posts_last_1h: number;
      posts_last_24h: number;
      last_indexed_at: string | null;
      updated_at: string;
    }>();

    const results = cached.results ?? [];
    if (results.length > 0) {
      const newest = Math.max(
        ...results.map((r) => new Date(r.updated_at.replace(" ", "T") + (r.updated_at.endsWith("Z") ? "" : "Z")).getTime() || 0),
      );
      if (Date.now() - newest < maxAgeMs) {
        return results.map((r) => ({
          feedId: r.feed_id,
          recordName: r.record_name,
          postCount: Number(r.post_count),
          postsLast1h: Number(r.posts_last_1h),
          postsLast24h: Number(r.posts_last_24h),
          lastIndexedAt: r.last_indexed_at,
          updatedAt: r.updated_at,
        }));
      }
    }
  } catch {
    // Cache table missing or empty — fall back to recompute
  }

  return refreshFeedStatsCache(env);
}

/**
 * Incrementally backfills legacy `indexed_posts.algo_tags` into normalized `post_tags`
 * in safe D1 batches so live databases never hit row-write or parameter limits.
 */
export async function runPostTagsBackfill(
  env: Env,
  batchSize = 400,
): Promise<{ processed: number; inserted: number; done: boolean }> {
  const cursorRow = await env.DB.prepare(
    "SELECT value FROM cron_settings WHERE key = 'post_tags_backfill_cursor'",
  )
    .first<{ value: string }>()
    .catch(() => null);

  if (cursorRow?.value === "done") {
    return { processed: 0, inserted: 0, done: true };
  }

  const lastId = parseInt(cursorRow?.value ?? "0", 10) || 0;
  const rows = await env.DB.prepare(
    `SELECT id, uri, algo_tags, indexed_at
     FROM indexed_posts
     WHERE id > ? AND algo_tags != ''
     ORDER BY id ASC
     LIMIT ?`,
  )
    .bind(lastId, batchSize)
    .all<{ id: number; uri: string; algo_tags: string; indexed_at: string }>();

  const batchRows = rows.results ?? [];
  if (batchRows.length === 0) {
    await env.DB.prepare(
      `INSERT INTO cron_settings (key, value) VALUES ('post_tags_backfill_cursor', 'done')
       ON CONFLICT(key) DO UPDATE SET value = 'done', updated_at = datetime('now')`,
    )
      .run()
      .catch(() => {});
    return { processed: 0, inserted: 0, done: true };
  }

  const stmts: D1PreparedStatement[] = [];
  let maxId = lastId;

  for (const row of batchRows) {
    if (row.id > maxId) maxId = row.id;
    const tags = [...new Set(row.algo_tags.split(",").map((t) => t.trim()).filter(Boolean))];
    for (const tag of tags) {
      stmts.push(
        env.DB.prepare(
          "INSERT OR IGNORE INTO post_tags (uri, tag, indexed_at) VALUES (?, ?, ?)",
        ).bind(row.uri, tag, row.indexed_at),
      );
    }
  }

  const D1_BATCH_CHUNK = 100;
  for (let i = 0; i < stmts.length; i += D1_BATCH_CHUNK) {
    await env.DB.batch(stmts.slice(i, i + D1_BATCH_CHUNK));
  }

  const nextCursor = batchRows.length < batchSize ? "done" : String(maxId);
  await env.DB.prepare(
    `INSERT INTO cron_settings (key, value) VALUES ('post_tags_backfill_cursor', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  )
    .bind(nextCursor)
    .run()
    .catch(() => {});

  return {
    processed: batchRows.length,
    inserted: stmts.length,
    done: nextCursor === "done",
  };
}
