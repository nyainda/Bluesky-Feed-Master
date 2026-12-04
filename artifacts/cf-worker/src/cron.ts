/**
 * feedforge-cron — Unified single-trigger Cloudflare Cron Worker.
 *
 * Runs on a single schedule (every 3 minutes, 480 invocations/day instead of 1,440/day)
 * and rotates job families across tick slots so each invocation stays safely
 * under Cloudflare Workers Free tier's 10ms active CPU and 50-subrequest limits:
 *
 *   Even ticks (every 6 min):
 *     - Jetstream firehose indexer (CPU-isolated, pre-parse regex filter)
 *     - Due scheduled posts check (1 indexed read; only invokes Bluesky when due)
 *
 *   Odd ticks (every 6 min):
 *     - Scheduled unfollow drain (1 indexed read early-exit when empty; returns early if drained)
 *     - Rotating secondary slots when drain is idle:
 *         Slot 0: Search-API supplemental backfill + historical post_tags backfill
 *         Slot 1: Author scoring + Feed rankings + Feed stats cache refresh
 *         Slot 2: Scheduled follow drain + follow-back check + auto-follow discovery
 *         Slot 3: Auto-unfollow scan + queue-all scan + amplifier + auto-amplify + feed boost + daily cleanup
 */

import { runIndexer, runCleanup } from "./lib/indexer";
import { runScheduler } from "./lib/scheduler";
import { runAuthorScoring } from "./lib/author-scoring";
import { precomputeFeedRankings } from "./lib/feed-ranking";
import { runAutoUnfollow } from "./lib/auto-unfollow";
import { runAmplifier } from "./lib/amplifier";
import { runAutoAmplify } from "./lib/auto-amplify";
import { runScheduledUnfollow } from "./lib/scheduled-unfollow";
import { runQueueAllScan } from "./lib/queue-all-scan";
import { runAutoFollow } from "./lib/auto-follow";
import { runScheduledFollow, runFollowBackCheck } from "./lib/scheduled-follow";
import { runJetstreamIndexer } from "./lib/jetstream";
import { runFeedBoost } from "./lib/feed-boost";
import { refreshFeedStatsCache, runPostTagsBackfill } from "./lib/d1-metrics";
import type { Env } from "./index";

export interface CronEnv extends Env {}

const CLEANUP_HOUR_UTC = 2;

async function recordTick(env: CronEnv, key: string) {
  await env.DB.prepare(
    `INSERT INTO cron_settings (key, value) VALUES (?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = datetime('now'), updated_at = datetime('now')`,
  )
    .bind(key)
    .run()
    .catch(() => {});
}

async function runJob(env: CronEnv, name: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[cron] Job "${name}" failed:`, message);
    await env.DB.prepare(
      `INSERT INTO cron_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    )
      .bind(`last_job_error_${name}`, `${new Date().toISOString()} :: ${message}`)
      .run()
      .catch(() => {});
  }
}

async function runSchedulerIfDue(env: CronEnv) {
  // Fast indexed check (idx_scheduled_posts_status_at) before loading @atproto/api
  const row = await env.DB.prepare(
    `SELECT id FROM scheduled_posts WHERE status = 'pending' AND scheduled_at <= datetime('now') LIMIT 1`,
  )
    .first<{ id: number }>()
    .catch(() => null);
  const failedRow = !row
    ? await env.DB.prepare(
        `SELECT id FROM scheduled_posts WHERE status = 'failed' LIMIT 1`,
      )
        .first<{ id: number }>()
        .catch(() => null)
    : null;

  if (!row && !failedRow) return;
  await runScheduler(env);
}

async function runDailyCleanupIfDue(env: CronEnv) {
  const now = new Date();
  if (now.getUTCHours() !== CLEANUP_HOUR_UTC) return;

  const today = now.toISOString().slice(0, 10);
  const row = await env.DB.prepare("SELECT value FROM cron_settings WHERE key = 'last_cleanup_date'")
    .first<{ value: string }>()
    .catch(() => null);
  if (row?.value === today) return;

  await runCleanup(env);
  await env.DB.prepare(
    `INSERT INTO cron_settings (key, value) VALUES ('last_cleanup_date', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  )
    .bind(today)
    .run()
    .catch(() => {});
}

async function recordSlot(env: CronEnv, slot: string) {
  await env.DB.prepare(
    `INSERT INTO cron_settings (key, value) VALUES ('cron_last_slot', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  )
    .bind(slot)
    .run()
    .catch(() => {});
  return { slot };
}

export async function dispatchCronTick(env: CronEnv, scheduledTimeMs = Date.now()): Promise<{ slot: string }> {
  await recordTick(env, "last_cron_tick");

  const tickIndex = Math.floor(scheduledTimeMs / 180_000);
  const isEvenTick = tickIndex % 2 === 0;

  if (isEvenTick) {
    await recordTick(env, "last_cron_tick_jetstream");
    await runJob(env, "jetstream", () => runJetstreamIndexer(env));
    await runJob(env, "scheduler", () => runSchedulerIfDue(env));
    return recordSlot(env, "jetstream");
  }

  // Odd tick: drain unfollow queue if active, else run rotating secondary slot
  await recordTick(env, "last_cron_tick_social");

  let drained = false;
  try {
    const result = await runScheduledUnfollow(env);
    drained = result.drained;
  } catch (err) {
    console.error("[cron] scheduled_unfollow failed:", err instanceof Error ? err.message : String(err));
  }

  if (drained) {
    return recordSlot(env, "social_drain");
  }

  const oddSlot = Math.floor((tickIndex - 1) / 2) % 4;
  await recordTick(env, "last_cron_tick_content");

  if (oddSlot === 0) {
    await runJob(env, "indexer", () => runIndexer(env, { maxFeeds: 1 }));
    await runJob(env, "post_tags_backfill", () => runPostTagsBackfill(env, 400));
    return recordSlot(env, "content_indexer");
  }

  if (oddSlot === 1) {
    await runJob(env, "author_scoring", () => runAuthorScoring(env));
    await runJob(env, "feed_ranking", () => precomputeFeedRankings(env));
    await runJob(env, "feed_stats_cache", () => refreshFeedStatsCache(env));
    return recordSlot(env, "content_ranking");
  }

  if (oddSlot === 2) {
    await runJob(env, "scheduled_follow", () => runScheduledFollow(env));
    await runJob(env, "follow_back_check", () => runFollowBackCheck(env));
    await runJob(env, "auto_follow", () => runAutoFollow(env));
    return recordSlot(env, "social_follow");
  }

  await runJob(env, "auto_unfollow", () => runAutoUnfollow(env));
  await runJob(env, "queue_all_scan", () => runQueueAllScan(env));
  await runJob(env, "amplifier", () => runAmplifier(env));
  await runJob(env, "auto_amplify", () => runAutoAmplify(env));
  await runJob(env, "feed_boost", () => runFeedBoost(env));
  await runJob(env, "daily_cleanup", () => runDailyCleanupIfDue(env));
  return recordSlot(env, "maintenance");
}

export default {
  async fetch(_request: Request): Promise<Response> {
    return Response.json({ status: "ok", worker: "feedforge-cron", schedule: "*/3 * * * *" });
  },

  async scheduled(event: ScheduledEvent, env: CronEnv, ctx: ExecutionContext) {
    ctx.waitUntil(dispatchCronTick(env, event.scheduledTime));
  },
};
