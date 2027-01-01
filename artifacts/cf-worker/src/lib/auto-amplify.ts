import type { Env } from "../index";

export interface AutoAmplifySettings {
  enabled: boolean;
  minScore: number;
  maxPerDay: number;
  delayMinutes: number;
}

const DEFAULT_SETTINGS: AutoAmplifySettings = {
  enabled: false,
  minScore: 0.3,
  maxPerDay: 3,
  delayMinutes: 60,
};

export function settingsKey(feedId: number) {
  return `auto_amplify_feed_${feedId}`;
}

export async function getAutoAmplifySettings(env: Env, feedId: number): Promise<AutoAmplifySettings> {
  const row = await env.DB.prepare("SELECT value FROM cron_settings WHERE key = ?")
    .bind(settingsKey(feedId))
    .first<{ value: string }>();
  if (!row) return { ...DEFAULT_SETTINGS };
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(row.value) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function setAutoAmplifySettings(env: Env, feedId: number, settings: AutoAmplifySettings): Promise<void> {
  const key = settingsKey(feedId);
  const value = JSON.stringify(settings);
  await env.DB.prepare(
    "INSERT INTO cron_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = datetime('now')",
  )
    .bind(key, value, value)
    .run();
}

export async function runAutoAmplify(env: Env): Promise<void> {
  const feeds = await env.DB.prepare(
    "SELECT id, record_name FROM feeds WHERE is_active = 1",
  ).all<{ id: number; record_name: string }>();

  if (!feeds.results?.length) return;

  // Load all per-feed settings in one indexed query instead of one query per feed.
  const keys = feeds.results.map((feed) => settingsKey(feed.id));
  const settingsRows = await env.DB.prepare(
    `SELECT key, value FROM cron_settings WHERE key IN (${keys.map(() => "?").join(",")})`,
  ).bind(...keys).all<{ key: string; value: string }>();

  const settingsByKey = new Map<string, AutoAmplifySettings>();
  for (const row of settingsRows.results ?? []) {
    try {
      settingsByKey.set(row.key, { ...DEFAULT_SETTINGS, ...JSON.parse(row.value) });
    } catch {
      settingsByKey.set(row.key, { ...DEFAULT_SETTINGS });
    }
  }

  const enabledFeeds = feeds.results
    .map((feed) => ({
      feed,
      settings: settingsByKey.get(settingsKey(feed.id)) ?? { ...DEFAULT_SETTINGS },
    }))
    .filter(({ settings }) => settings.enabled);

  // No feature enabled: stop here without querying amplification_queue.
  if (enabledFeeds.length === 0) return;

  const today = new Date().toISOString().slice(0, 10);
  const startOfDay = `${today}T00:00:00.000Z`;

  // The daily cap is global to amplification_queue (same as the previous query).
  // Read it once and increment locally as this invocation queues posts.
  const todayRow = await env.DB.prepare(
    "SELECT COUNT(*) AS cnt FROM amplification_queue WHERE created_at >= ? AND status IN ('pending', 'done')",
  )
    .bind(startOfDay)
    .first<{ cnt: number }>();
  let queuedToday = todayRow?.cnt ?? 0;

  for (const { feed, settings } of enabledFeeds) {
    const { minScore, maxPerDay, delayMinutes } = settings;
    if (queuedToday >= maxPerDay) continue;

    const topPost = await env.DB.prepare(`
      SELECT frp.post_uri, ip.cid, ip.text, frp.final_score
      FROM feed_ranked_posts frp
      JOIN indexed_posts ip ON ip.uri = frp.post_uri
      WHERE frp.feed_id = ?
        AND frp.final_score >= ?
        AND frp.post_uri NOT IN (
          SELECT post_uri FROM amplification_queue
          WHERE created_at >= ? AND status IN ('pending', 'done')
        )
      ORDER BY frp.final_score DESC
      LIMIT 1
    `)
      .bind(feed.id, minScore, startOfDay)
      .first<{ post_uri: string; cid: string; text: string; final_score: number }>();

    if (!topPost) continue;

    const amplifyAt = new Date(Date.now() + delayMinutes * 60 * 1000).toISOString();
    await env.DB.prepare(
      "INSERT INTO amplification_queue (post_uri, post_cid, post_text, amplify_at, status) VALUES (?, ?, ?, ?, 'pending')",
    )
      .bind(topPost.post_uri, topPost.cid, topPost.text.slice(0, 300), amplifyAt)
      .run();

    queuedToday++;
    console.log(
      `[auto-amplify] Queued ${topPost.post_uri} for feed ${feed.id} (score=${topPost.final_score.toFixed(3)}) at ${amplifyAt}`,
    );
  }
}
