import { eq } from "drizzle-orm";
import { createDb, feedsTable } from "../db";
import type { Env } from "../index";
import { computeQualityScore, computeRecencyDecay } from "./quality-layer";
import { parseFeedFilterConfig, type RankingMode } from "./feed-rules";
import { recordD1Meta } from "./d1-metrics";

const MODE_WEIGHTS: Record<
  RankingMode,
  { author: number; engagementVelocity: number; quality: number; recency: number; altBonus: number }
> = {
  balanced: { author: 0.25, engagementVelocity: 0.3, quality: 0.1, recency: 0.35, altBonus: 0.04 },
  chronological: { author: 0.05, engagementVelocity: 0.05, quality: 0.05, recency: 0.85, altBonus: 0.02 },
  velocity: { author: 0.15, engagementVelocity: 0.5, quality: 0.15, recency: 0.2, altBonus: 0.03 },
  curated: { author: 0.4, engagementVelocity: 0.2, quality: 0.2, recency: 0.2, altBonus: 0.08 },
};

const CANDIDATE_MAX_AGE_HOURS = 72;
const RANKING_COOLDOWN_MS = 14 * 60 * 1_000;
const CANDIDATE_LIMIT = 50;

function safeFinite(n: number, fallback = 0): number {
  return Number.isFinite(n) ? n : fallback;
}

export async function precomputeFeedRankings(
  env: Env,
  options?: { force?: boolean },
): Promise<void> {
  if (!options?.force) {
    const lastRunRow = await env.DB.prepare(
      "SELECT value FROM cron_settings WHERE key = 'last_ranking_run'",
    ).first<{ value: string }>();

    if (lastRunRow?.value) {
      const ageMs = Date.now() - new Date(lastRunRow.value).getTime();
      if (ageMs < RANKING_COOLDOWN_MS) {
        console.log(
          `[feed-ranking] Skipping — ran ${Math.round(ageMs / 60_000)}m ago (cooldown: ${RANKING_COOLDOWN_MS / 60_000}m)`,
        );
        return;
      }
    }
  }

  await env.DB.prepare(
    "INSERT INTO cron_settings (key, value) VALUES ('last_ranking_run', datetime('now')) ON CONFLICT(key) DO UPDATE SET value = datetime('now'), updated_at = datetime('now')",
  )
    .run()
    .catch(() => {});

  const db = createDb(env.DB);
  const feeds = await db.select().from(feedsTable).where(eq(feedsTable.isActive, true));
  if (feeds.length === 0) return;

  // Fetch recent Bluesky interaction adjustments (`sendInteractions` feedback) in ONE query
  const interactionBoostByUri = new Map<string, number>();
  try {
    const sinceIso = new Date(Date.now() - 72 * 3_600_000).toISOString();
    const intRows = await env.DB.prepare(
      `SELECT
         item_uri,
         SUM(
           CASE
             WHEN event LIKE '%requestLess%' THEN -0.35
             WHEN event LIKE '%requestMore%' THEN 0.25
             WHEN event LIKE '%interactionLike%' THEN 0.08
             WHEN event LIKE '%interactionRepost%' THEN 0.12
             WHEN event LIKE '%interactionQuote%' THEN 0.14
             WHEN event LIKE '%interactionReply%' THEN 0.10
             WHEN event LIKE '%interactionClickthrough%' THEN 0.03
             ELSE 0
           END
         ) AS delta
       FROM feed_interactions
       WHERE created_at >= ?
       GROUP BY item_uri`,
    )
      .bind(sinceIso)
      .all<{ item_uri: string; delta: number }>();

    for (const r of intRows.results ?? []) {
      interactionBoostByUri.set(r.item_uri, Number(r.delta ?? 0));
    }
  } catch {
    // Non-fatal if feed_interactions table doesn't exist pre-migration
  }

  const cutoffIso = new Date(Date.now() - CANDIDATE_MAX_AGE_HOURS * 3_600_000).toISOString();

  for (const feed of feeds) {
    const mode = (["balanced", "chronological", "velocity", "curated"].includes(feed.rankingMode)
      ? feed.rankingMode
      : "balanced") as RankingMode;
    const weights = MODE_WEIGHTS[mode];
    const filterConfig = parseFeedFilterConfig(feed.filterConfigJson);
    const blockedSet = new Set(filterConfig.blockedAuthors);

    // Index-backed candidate fetch via post_tags(tag, indexed_at) — reads at most CANDIDATE_LIMIT rows!
    type CandidateRow = {
      uri: string;
      author: string;
      text: string;
      indexed_at: string;
      likes: number;
      reposts: number;
      replies: number;
      quotes: number;
      has_alt_text: number;
      author_score: number | null;
    };

    let candidates: CandidateRow[] = [];
    try {
      const res = await env.DB.prepare(
        `SELECT
           p.uri, p.author, p.text, p.indexed_at,
           p.likes, p.reposts, p.replies, p.quotes,
           COALESCE(p.has_alt_text, 0) AS has_alt_text,
           a.score AS author_score
         FROM post_tags pt
         JOIN indexed_posts p ON p.uri = pt.uri
         LEFT JOIN author_scores a ON a.did = p.author
         WHERE pt.tag = ? AND pt.indexed_at >= ?
         ORDER BY pt.indexed_at DESC
         LIMIT ?`,
      )
        .bind(feed.recordName, cutoffIso, CANDIDATE_LIMIT)
        .all<CandidateRow>();

      await recordD1Meta(env, res.meta, 1);
      candidates = res.results ?? [];
    } catch {
      candidates = [];
    }

    const scored = candidates
      .filter((post) => {
        if (blockedSet.has(post.author)) return false;
        if (filterConfig.minLikes > 0 && post.likes < filterConfig.minLikes) return false;
        if (filterConfig.minAuthorScore > 0 && (post.author_score ?? 0) < filterConfig.minAuthorScore) {
          return false;
        }
        return true;
      })
      .map((post) => {
        const ageMs = Date.now() - new Date(post.indexed_at).getTime();
        const ageMinutes = Math.max(1, ageMs / 60_000);
        const ageHours = ageMinutes / 60;

        const qualityScore = safeFinite(
          computeQualityScore({
            likes: post.likes,
            reposts: post.reposts,
            replies: post.replies,
            quotes: post.quotes,
            postAgeMinutes: ageMinutes,
            text: post.text,
          }),
        );

        const recency = safeFinite(computeRecencyDecay(ageMinutes));
        const rawEngagement = post.likes + post.reposts * 2 + post.replies * 3 + post.quotes * 2;
        const rawVelocity = rawEngagement / ageMinutes;
        const engagementVelocity = safeFinite(Math.tanh(rawVelocity / 5));

        const isTrending = ageHours < 3 && rawVelocity > 2;
        const trendingMultiplier = isTrending ? 1.2 : 1.0;

        const normalizedAuthor = safeFinite(Math.min(1, (post.author_score ?? 0) / 1000));
        const altBonus = post.has_alt_text === 1 ? weights.altBonus : 0;
        const interactionDelta = interactionBoostByUri.get(post.uri) ?? 0;

        const baseScore = safeFinite(
          weights.author * normalizedAuthor +
            weights.engagementVelocity * engagementVelocity +
            weights.quality * qualityScore +
            weights.recency * recency +
            altBonus +
            interactionDelta,
        );

        const finalScore = Math.max(0, safeFinite(baseScore * trendingMultiplier));
        return { post, finalScore, qualityScore };
      })
      .sort((a, b) => {
        const diff = b.finalScore - a.finalScore;
        if (Math.abs(diff) > 1e-10) return diff;
        return new Date(b.post.indexed_at).getTime() - new Date(a.post.indexed_at).getTime();
      })
      .map((row, i) => ({ ...row, rank: i + 1 }));

    const validRows = scored.filter((row) => Number.isFinite(row.finalScore));
    const computedAt = new Date().toISOString();

    // Execute DELETE + INSERTs in a single D1 batch transaction
    const batchStmts: D1PreparedStatement[] = [
      env.DB.prepare("DELETE FROM feed_ranked_posts WHERE feed_id = ?").bind(feed.id),
      ...validRows.map((row) =>
        env.DB.prepare(
          `INSERT INTO feed_ranked_posts (feed_id, post_uri, rank, final_score, quality_score, computed_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).bind(feed.id, row.post.uri, row.rank, row.finalScore, row.qualityScore, computedAt),
      ),
    ];

    const results = await env.DB.batch(batchStmts);
    for (const r of results) await recordD1Meta(env, r.meta, 1);

    console.log(
      `[feed-ranking] Feed "${feed.recordName}" (${mode}) — ${validRows.length} ranked posts written.`,
    );
  }
}
