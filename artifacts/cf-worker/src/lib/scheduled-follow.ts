import type { Env } from "../index";

const TABLE = "auto_follow_queue";
const BATCH_PER_CRON = 10;
const DELAY_MS = 180;
const FOLLOWBACK_CHECK_PER_TICK = 8; // Batched into 1 getProfiles() call!

export async function ensureFollowQueueTable(env: Env): Promise<void> {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS ${TABLE} (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      did             TEXT NOT NULL UNIQUE,
      handle          TEXT NOT NULL DEFAULT '',
      followers_count INTEGER NOT NULL DEFAULT 0,
      market          TEXT NOT NULL DEFAULT '',
      status          TEXT NOT NULL DEFAULT 'pending',
      queued_at       TEXT NOT NULL DEFAULT (datetime('now')),
      processed_at    TEXT
    )`,
  ).run();

  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS auto_follow_log (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      did                    TEXT NOT NULL UNIQUE,
      handle                 TEXT NOT NULL DEFAULT '',
      followers_count        INTEGER NOT NULL DEFAULT 0,
      market                 TEXT NOT NULL DEFAULT '',
      followed_at            TEXT NOT NULL DEFAULT (datetime('now')),
      follow_back_status     TEXT NOT NULL DEFAULT 'pending',
      follow_back_checked_at TEXT,
      unfollow_queued_at     TEXT
    )`,
  ).run();
}

export async function enqueueFollowItems(
  env: Env,
  items: Array<{ did: string; handle: string; followersCount: number; market: string }>,
): Promise<{ enqueued: number; skipped: number }> {
  await ensureFollowQueueTable(env);

  let enqueued = 0;
  let skipped = 0;
  const CHUNK = 50;

  for (let i = 0; i < items.length; i += CHUNK) {
    const chunk = items.slice(i, i + CHUNK);
    const stmts = chunk.map((item) =>
      env.DB.prepare(
        `INSERT INTO ${TABLE} (did, handle, followers_count, market) VALUES (?, ?, ?, ?)
         ON CONFLICT(did) DO NOTHING`,
      ).bind(item.did, item.handle, item.followersCount, item.market),
    );
    const results = await env.DB.batch(stmts);
    for (const r of results) {
      if ((r.meta as { changes?: number })?.changes ?? 0 > 0) enqueued++;
      else skipped++;
    }
  }

  return { enqueued, skipped };
}

export async function getFollowQueueStatus(env: Env): Promise<{
  pending: number;
  done: number;
  failed: number;
  total: number;
  estimatedMinutesLeft: number;
}> {
  try {
    await ensureFollowQueueTable(env);
    const rows = await env.DB.prepare(
      `SELECT status, COUNT(*) as cnt FROM ${TABLE} GROUP BY status`,
    ).all<{ status: string; cnt: number }>();

    const counts: Record<string, number> = { pending: 0, done: 0, failed: 0 };
    for (const row of rows.results) {
      if (row.status in counts) counts[row.status] = Number(row.cnt);
    }
    const total = counts.pending + counts.done + counts.failed;
    return {
      pending: counts.pending,
      done: counts.done,
      failed: counts.failed,
      total,
      estimatedMinutesLeft: Math.ceil((counts.pending / BATCH_PER_CRON) * 3),
    };
  } catch {
    return { pending: 0, done: 0, failed: 0, total: 0, estimatedMinutesLeft: 0 };
  }
}

export async function clearFollowQueue(env: Env): Promise<void> {
  try {
    await env.DB.prepare(`DELETE FROM ${TABLE} WHERE status IN ('pending','done','failed')`).run();
  } catch {}
}

/**
 * Batch-hydrates profiles in ONE API call (vs 10 separate calls), gates on follower counts,
 * post minimum, and follow-churn ratio, then follows cleanly with 429 rate-limit protection.
 */
export async function runScheduledFollow(env: Env): Promise<void> {
  if (!env.BLUESKY_HANDLE || !env.BLUESKY_APP_PASSWORD) return;

  try {
    const rlRow = await env.DB.prepare(
      "SELECT value FROM cron_settings WHERE key = 'rate_limit_until'",
    ).first<{ value: string }>();
    if (rlRow?.value && Date.now() < new Date(rlRow.value).getTime()) {
      console.log("[scheduled-follow] Rate limit cooldown active — skipping");
      return;
    }
  } catch {}

  await ensureFollowQueueTable(env);

  let pendingRow: { cnt: number } | null = null;
  try {
    await env.DB.prepare(
      `UPDATE ${TABLE} SET status = 'pending', processed_at = NULL, queued_at = datetime('now')
       WHERE status = 'failed' AND datetime(processed_at, '+15 minutes') < datetime('now')`,
    ).run();

    pendingRow = await env.DB.prepare(
      `SELECT COUNT(*) as cnt FROM ${TABLE} WHERE status = 'pending'`,
    ).first<{ cnt: number }>();
  } catch {
    return;
  }

  if (!pendingRow || pendingRow.cnt === 0) return;

  const { getAuthenticatedAgent } = await import("./bsky-session");
  let agent;
  try {
    agent = await getAuthenticatedAgent(env);
  } catch (err) {
    console.error("[scheduled-follow] Login failed:", err);
    return;
  }

  const rowsRes = await env.DB.prepare(
    `SELECT id, did, handle, followers_count, market FROM ${TABLE}
     WHERE status = 'pending' ORDER BY queued_at ASC LIMIT ${BATCH_PER_CRON}`,
  ).all<{ id: number; did: string; handle: string; followers_count: number; market: string }>();

  const rows = rowsRes.results ?? [];
  if (rows.length === 0) return;

  const [minFRow, maxFRow, minPRow, minRatioRow] = await Promise.all([
    env.DB.prepare("SELECT value FROM cron_settings WHERE key = 'auto_follow_min_followers'").first<{ value: string }>(),
    env.DB.prepare("SELECT value FROM cron_settings WHERE key = 'auto_follow_max_followers'").first<{ value: string }>(),
    env.DB.prepare("SELECT value FROM cron_settings WHERE key = 'auto_follow_min_posts'").first<{ value: string }>(),
    env.DB.prepare("SELECT value FROM cron_settings WHERE key = 'auto_follow_min_ratio'").first<{ value: string }>(),
  ]);

  const minFollowers = Math.max(0, parseInt(minFRow?.value ?? "100", 10) || 100);
  const maxFollowers = Math.max(0, parseInt(maxFRow?.value ?? "50000", 10) || 50000);
  const minPosts = Math.max(0, parseInt(minPRow?.value ?? "5", 10) || 5);
  const minRatio = Math.max(0, parseFloat(minRatioRow?.value ?? "0.15") || 0.15);

  // Batch hydrate all pending profiles in 1 API call instead of N serial calls!
  const profileMap = new Map<
    string,
    { followersCount: number; followsCount: number; postsCount: number; alreadyFollowing: boolean; avatar?: string }
  >();
  try {
    const profRes = await agent.getProfiles({ actors: rows.map((r) => r.did) });
    for (const p of profRes.data.profiles) {
      profileMap.set(p.did, {
        followersCount: p.followersCount ?? 0,
        followsCount: p.followsCount ?? 0,
        postsCount: p.postsCount ?? 0,
        alreadyFollowing: Boolean(p.viewer?.following),
        avatar: p.avatar,
      });
    }
  } catch (err) {
    console.warn("[scheduled-follow] Batch getProfiles failed:", err instanceof Error ? err.message : String(err));
  }

  let done = 0;
  let failed = 0;
  let skipped = 0;

  for (const row of rows) {
    const prof = profileMap.get(row.did);
    let storedFollowers = row.followers_count;

    if (prof) {
      storedFollowers = prof.followersCount;
      const ratio = prof.followsCount > 100 ? prof.followersCount / prof.followsCount : 1;
      const failsGate =
        prof.alreadyFollowing ||
        prof.followersCount < minFollowers ||
        (maxFollowers > 0 && prof.followersCount > maxFollowers) ||
        prof.postsCount < minPosts ||
        ratio < minRatio;

      if (failsGate) {
        await env.DB.prepare(
          `UPDATE ${TABLE} SET status = 'done', followers_count = ?, processed_at = datetime('now') WHERE id = ?`,
        )
          .bind(storedFollowers, row.id)
          .run()
          .catch(() => {});
        skipped++;
        continue;
      }
    }

    try {
      await agent.follow(row.did);

      await env.DB.batch([
        env.DB.prepare(
          `UPDATE ${TABLE} SET status = 'done', followers_count = ?, processed_at = datetime('now') WHERE id = ?`,
        ).bind(storedFollowers > 0 ? storedFollowers : 0, row.id),
        env.DB.prepare(
          `INSERT INTO auto_follow_log (did, handle, followers_count, market)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(did) DO UPDATE SET
             followed_at = datetime('now'),
             followers_count = excluded.followers_count,
             follow_back_status = 'pending',
             follow_back_checked_at = NULL,
             unfollow_queued_at = NULL`,
        ).bind(row.did, row.handle, storedFollowers > 0 ? storedFollowers : 0, row.market),
      ]);
      done++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("429") || msg.toLowerCase().includes("rate limit")) {
        const until = new Date(Date.now() + 30 * 60_000).toISOString();
        await env.DB.prepare(
          "INSERT INTO cron_settings (key, value) VALUES ('rate_limit_until', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
          .bind(until)
          .run()
          .catch(() => {});
        break;
      }
      await env.DB.prepare(
        `UPDATE ${TABLE} SET status = 'failed', processed_at = datetime('now') WHERE id = ?`,
      )
        .bind(row.id)
        .run();
      failed++;
    }

    await new Promise((r) => setTimeout(r, DELAY_MS));
  }

  console.log(`[scheduled-follow] done=${done}, skipped=${skipped}, failed=${failed}`);
}

/**
 * Batch-checks follow-back status via ONE getProfiles() call for up to 8 overdue accounts per tick.
 */
export async function runFollowBackCheck(env: Env): Promise<void> {
  if (!env.BLUESKY_HANDLE || !env.BLUESKY_APP_PASSWORD) return;

  await ensureFollowQueueTable(env);

  const followbackDaysRow = await env.DB.prepare(
    "SELECT value FROM cron_settings WHERE key = 'auto_follow_followback_days'",
  ).first<{ value: string }>();
  const followbackDays = Math.max(1, parseInt(followbackDaysRow?.value ?? "7", 10));

  let rows: { results: Array<{ did: string; handle: string }> };
  try {
    rows = await env.DB.prepare(
      `SELECT did, handle FROM auto_follow_log
       WHERE follow_back_status = 'pending'
         AND datetime(followed_at, '+' || ? || ' days') < datetime('now')
         AND (follow_back_checked_at IS NULL OR datetime(follow_back_checked_at, '+1 day') < datetime('now'))
       LIMIT ?`,
    )
      .bind(followbackDays, FOLLOWBACK_CHECK_PER_TICK)
      .all<{ did: string; handle: string }>();
  } catch {
    return;
  }

  if (rows.results.length === 0) return;

  const { getAuthenticatedAgent } = await import("./bsky-session");
  let agent;
  try {
    agent = await getAuthenticatedAgent(env);
  } catch {
    return;
  }

  const followedBackMap = new Map<string, boolean>();
  try {
    const res = await agent.getProfiles({ actors: rows.results.map((r) => r.did) });
    for (const p of res.data.profiles) {
      followedBackMap.set(p.did, Boolean(p.viewer?.followedBy));
    }
  } catch {
    return;
  }

  const stmts: D1PreparedStatement[] = [];
  const toUnfollow: Array<{ did: string }> = [];

  for (const row of rows.results) {
    const followedBack = followedBackMap.get(row.did);
    if (followedBack === undefined) {
      stmts.push(
        env.DB.prepare(
          `UPDATE auto_follow_log SET follow_back_checked_at = datetime('now') WHERE did = ?`,
        ).bind(row.did),
      );
    } else if (followedBack) {
      stmts.push(
        env.DB.prepare(
          `UPDATE auto_follow_log SET follow_back_status = 'followed', follow_back_checked_at = datetime('now') WHERE did = ?`,
        ).bind(row.did),
      );
    } else {
      toUnfollow.push({ did: row.did });
      stmts.push(
        env.DB.prepare(
          `UPDATE auto_follow_log SET follow_back_status = 'unfollowed', follow_back_checked_at = datetime('now'), unfollow_queued_at = datetime('now') WHERE did = ?`,
        ).bind(row.did),
      );
    }
  }

  if (stmts.length > 0) {
    await env.DB.batch(stmts).catch(() => {});
  }

  if (toUnfollow.length > 0) {
    try {
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS unfollow_scheduled_queue (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          did          TEXT NOT NULL UNIQUE,
          follow_uri   TEXT,
          status       TEXT NOT NULL DEFAULT 'pending',
          queued_at    TEXT NOT NULL DEFAULT (datetime('now')),
          processed_at TEXT
        )`,
      ).run();
      await env.DB.batch(
        toUnfollow.map((item) =>
          env.DB.prepare(
            `INSERT INTO unfollow_scheduled_queue (did, follow_uri) VALUES (?, NULL) ON CONFLICT(did) DO NOTHING`,
          ).bind(item.did),
        ),
      );
    } catch {}
  }
}
