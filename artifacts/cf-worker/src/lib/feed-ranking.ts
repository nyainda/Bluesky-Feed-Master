import { eq } from "drizzle-orm";
import { createDb, feedsTable } from "../db";
import type { Env } from "../index";
import {
  computeDiscussionScore,
  computeGravityScore,
  computeQualityScore,
  computeRecencyDecay,
  computeWeightedEngagement,
} from "./quality-layer";
import {
  normalizeRankingMode,
  parseFeedFilterConfig,
  type FeedFilterConfig,
  type RankingMode,
} from "./feed-rules";
import { recordD1Meta } from "./d1-metrics";

const MODE_WEIGHTS: Record<
  RankingMode,
  { author: number; engagementVelocity: number; quality: number; recency: number; altBonus: number }
> = {
  balanced: { author: 0.25, engagementVelocity: 0.3, quality: 0.1, recency: 0.35, altBonus: 0.04 },
  chronological: { author: 0.05, engagementVelocity: 0.05, quality: 0.05, recency: 0.85, altBonus: 0.02 },
  velocity: { author: 0.15, engagementVelocity: 0.5, quality: 0.15, recency: 0.2, altBonus: 0.03 },
  curated: { author: 0.4, engagementVelocity: 0.2, quality: 0.2, recency: 0.2, altBonus: 0.08 },
  gravity: { author: 0.15, engagementVelocity: 0.45, quality: 0.15, recency: 0.25, altBonus: 0.04 },
  discussion: { author: 0.2, engagementVelocity: 0.25, quality: 0.35, recency: 0.2, altBonus: 0.05 },
};

const CANDIDATE_MAX_AGE_HOURS = 72;
const RANKING_COOLDOWN_MS = 14 * 60 * 1_000;
const CANDIDATE_LIMIT = 60;

export interface RankingCandidateRow {
  uri: string;
  author: string;
  text: string;
  indexed_at: string;
  likes: number;
  reposts: number;
  replies: number;
  quotes: number;
  has_media?: number;
  has_alt_text: number;
  hashtag_count?: number;
  author_score: number | null;
}

export interface ScoreBreakdown {
  authorComponent: number;
  velocityComponent: number;
  qualityComponent: number;
  recencyComponent: number;
  modeSignal: number;
  altBonus: number;
  interactionDelta: number;
  trendingMultiplier: number;
  diversityMultiplier: number;
  reasonSummary: string;
}

export interface RankedCandidateResult {
  post: RankingCandidateRow;
  finalScore: number;
  qualityScore: number;
  rank: number;
  breakdown: ScoreBreakdown;
}

function safeFinite(n: number, fallback = 0): number {
  return Number.isFinite(n) ? n : fallback;
}

function textFingerprint(text: string): string {
  return text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 64);
}

/**
 * Pure ranking scorer shared by both cron precomputation and live Feed Lab Simulator (`POST /feeds/:id/simulate`).
 */
export function scoreFeedCandidates(
  candidates: RankingCandidateRow[],
  mode: RankingMode,
  filterConfig: FeedFilterConfig,
  interactionBoostByUri: Map<string, number>,
  nowMs = Date.now(),
): RankedCandidateResult[] {
  const defaultW = MODE_WEIGHTS[mode] ?? MODE_WEIGHTS.balanced;
  const w = {
    author: filterConfig.weights?.author ?? defaultW.author,
    engagementVelocity: filterConfig.weights?.velocity ?? defaultW.engagementVelocity,
    quality: filterConfig.weights?.quality ?? defaultW.quality,
    recency: filterConfig.weights?.recency ?? defaultW.recency,
    altBonus: filterConfig.weights?.altBonus ?? defaultW.altBonus,
  };
  const blockedSet = new Set(filterConfig.blockedAuthors);
  const pinnedSet = new Set(filterConfig.pinnedPostUris ?? []);

  const initialScored = candidates
    .filter((post) => {
      if (blockedSet.has(post.author)) return false;
      if (filterConfig.minLikes > 0 && post.likes < filterConfig.minLikes) return false;
      if (filterConfig.minAuthorScore > 0 && (post.author_score ?? 0) < filterConfig.minAuthorScore) {
        return false;
      }
      return true;
    })
    .map((post) => {
      const rawCreatedMs = new Date(
        post.indexed_at.includes("T") ? post.indexed_at : `${post.indexed_at.replace(" ", "T")}Z`,
      ).getTime();
      const isSpoofedTimestamp = !Number.isFinite(rawCreatedMs) || rawCreatedMs > nowMs + 5 * 60_000;
      const ageMs = isSpoofedTimestamp
        ? 72 * 3_600_000
        : Math.max(60_000, nowMs - rawCreatedMs);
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
          hasMedia: post.has_media,
          hasAltText: post.has_alt_text,
          hashtagCount: post.hashtag_count,
        }),
      );

      const recency = safeFinite(computeRecencyDecay(ageMinutes, mode === "chronological" ? 2 : 4));
      const rawEngagement = computeWeightedEngagement(post);
      const rawVelocity = rawEngagement / ageMinutes;
      const engagementVelocity = safeFinite(Math.tanh(rawVelocity / 5));

      let modeSignal = 0;
      if (mode === "gravity") {
        modeSignal = computeGravityScore(rawEngagement, ageHours, filterConfig.gravity || 1.6) * 0.4;
      } else if (mode === "discussion") {
        modeSignal = computeDiscussionScore(post) * 0.4;
      }

      const isTrending = ageHours < 2 && rawVelocity > 1.8;
      const trendingMultiplier = pinnedSet.has(post.uri) ? 2.5 : isTrending ? 1.25 : 1.0;

      const normalizedAuthor = safeFinite(Math.min(1, (post.author_score ?? 0) / 1000));
      const authorComponent = w.author * normalizedAuthor;
      const velocityComponent = w.engagementVelocity * engagementVelocity;
      const qualityComponent = w.quality * qualityScore;
      const recencyComponent = w.recency * recency;
      const altBonus = post.has_alt_text === 1 ? w.altBonus : 0;
      const interactionDelta = interactionBoostByUri.get(post.uri) ?? 0;

      const rawScore = safeFinite(
        authorComponent +
          velocityComponent +
          qualityComponent +
          recencyComponent +
          modeSignal +
          altBonus +
          interactionDelta,
      );

      return {
        post,
        rawScore: Math.max(0, rawScore * trendingMultiplier),
        qualityScore,
        breakdown: {
          authorComponent,
          velocityComponent,
          qualityComponent,
          recencyComponent,
          modeSignal,
          altBonus,
          interactionDelta,
          trendingMultiplier,
          diversityMultiplier: 1,
          reasonSummary: "",
        },
      };
    })
    .sort((a, b) => {
      const diff = b.rawScore - a.rawScore;
      if (Math.abs(diff) > 1e-10) return diff;
      return new Date(b.post.indexed_at).getTime() - new Date(a.post.indexed_at).getTime();
    });

  // Deduplicate copy-pasta & apply progressive per-author diversity penalty
  const seenFingerprints = new Set<string>();
  const authorCounts = new Map<string, number>();
  const maxPerAuthor = filterConfig.maxPostsPerAuthor ?? 3;
  const diverseList: Array<{
    post: RankingCandidateRow;
    finalScore: number;
    qualityScore: number;
    breakdown: ScoreBreakdown;
  }> = [];

  for (const item of initialScored) {
    const fp = textFingerprint(item.post.text);
    if (fp.length >= 24 && seenFingerprints.has(fp)) continue;
    if (fp.length >= 24) seenFingerprints.add(fp);

    const prevCount = authorCounts.get(item.post.author) ?? 0;
    if (maxPerAuthor > 0 && prevCount >= maxPerAuthor && !pinnedSet.has(item.post.uri)) {
      continue;
    }

    const diversityMultiplier =
      prevCount === 0 ? 1.0 : prevCount === 1 ? 0.6 : prevCount === 2 ? 0.3 : 0.12;
    authorCounts.set(item.post.author, prevCount + 1);

    const finalScore = Math.max(0, safeFinite(item.rawScore * diversityMultiplier));
    const breakdown: ScoreBreakdown = {
      ...item.breakdown,
      diversityMultiplier,
      reasonSummary: [
        pinnedSet.has(item.post.uri) ? "Pinned" : null,
        item.breakdown.trendingMultiplier > 1 && !pinnedSet.has(item.post.uri) ? "Trending Surge" : null,
        item.breakdown.interactionDelta > 0.05 ? "Community Boosted" : null,
        item.breakdown.altBonus > 0 ? "Alt-Text+" : null,
        diversityMultiplier < 1 ? `Author Cap x${diversityMultiplier}` : null,
      ]
        .filter(Boolean)
        .join(" • ") || `Mode: ${mode}`,
    };

    diverseList.push({
      post: item.post,
      finalScore,
      qualityScore: item.qualityScore,
      breakdown,
    });
  }

  return diverseList
    .sort((a, b) => b.finalScore - a.finalScore)
    .map((row, i) => ({ ...row, rank: i + 1 }));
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

  let feeds: Array<typeof feedsTable.$inferSelect> = [];
  try {
    const db = createDb(env.DB);
    feeds = await db.select().from(feedsTable).where(eq(feedsTable.isActive, true));
  } catch {
    const legacy = await env.DB.prepare(
      `SELECT id, record_name AS recordName, display_name AS displayName, description, avatar_url AS avatarUrl,
              is_active AS isActive, published_at AS publishedAt, created_at AS createdAt, updated_at AS updatedAt
       FROM feeds WHERE is_active = 1`,
    )
      .all<Omit<typeof feedsTable.$inferSelect, "rankingMode" | "filterConfigJson" | "tenantId">>()
      .catch(() => ({ results: [] }));
    feeds = (legacy.results ?? []).map((r) => ({
      ...r,
      tenantId: "default",
      isActive: Boolean(r.isActive),
      rankingMode: "balanced",
      filterConfigJson: "{}",
    }));
  }
  if (feeds.length === 0) return;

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
    // Pre-migration fallback
  }

  const cutoffIso = new Date(Date.now() - CANDIDATE_MAX_AGE_HOURS * 3_600_000).toISOString();

  for (const feed of feeds) {
    const mode = normalizeRankingMode(feed.rankingMode);
    const filterConfig = parseFeedFilterConfig(feed.filterConfigJson);

    let candidates: RankingCandidateRow[] = [];
    try {
      const res = await env.DB.prepare(
        `SELECT
           p.uri, p.author, p.text, p.indexed_at,
           p.likes, p.reposts, p.replies, p.quotes,
           COALESCE(p.has_media, 0) AS has_media,
           COALESCE(p.has_alt_text, 0) AS has_alt_text,
           COALESCE(p.hashtag_count, 0) AS hashtag_count,
           a.score AS author_score
         FROM post_tags pt
         JOIN indexed_posts p ON p.uri = pt.uri
         LEFT JOIN author_scores a ON a.did = p.author
         WHERE pt.tag = ? AND pt.indexed_at >= ?
         ORDER BY pt.indexed_at DESC
         LIMIT ?`,
      )
        .bind(feed.recordName, cutoffIso, CANDIDATE_LIMIT)
        .all<RankingCandidateRow>();

      await recordD1Meta(env, res.meta, 1);
      candidates = res.results ?? [];
    } catch {
      candidates = [];
    }

    const scored = scoreFeedCandidates(candidates, mode, filterConfig, interactionBoostByUri);
    const validRows = scored.filter((row) => Number.isFinite(row.finalScore));
    const computedAt = new Date().toISOString();

    // Upsert only changed ranking rows. The unique (feed_id, post_uri) index
    // lets us preserve unchanged rows and their computed_at timestamps.
    // Remove rows that are no longer in the newly computed result set.
    const batchStmts: D1PreparedStatement[] = validRows.map((row) =>
      env.DB.prepare(
        `INSERT INTO feed_ranked_posts
           (feed_id, post_uri, author_did, rank, final_score, quality_score, score_breakdown_json, computed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(feed_id, post_uri) DO UPDATE SET
           author_did = excluded.author_did,
           rank = excluded.rank,
           final_score = excluded.final_score,
           quality_score = excluded.quality_score,
           score_breakdown_json = excluded.score_breakdown_json,
           computed_at = excluded.computed_at
         WHERE feed_ranked_posts.author_did IS NOT excluded.author_did
            OR feed_ranked_posts.rank IS NOT excluded.rank
            OR feed_ranked_posts.final_score IS NOT excluded.final_score
            OR feed_ranked_posts.quality_score IS NOT excluded.quality_score
            OR feed_ranked_posts.score_breakdown_json IS NOT excluded.score_breakdown_json`,
      ).bind(
        feed.id,
        row.post.uri,
        row.post.author,
        row.rank,
        row.finalScore,
        row.qualityScore,
        JSON.stringify(row.breakdown),
        computedAt,
      ),
    );

    if (validRows.length > 0) {
      const keepPlaceholders = validRows.map(() => "?").join(",");
      batchStmts.push(
        env.DB.prepare(
          `DELETE FROM feed_ranked_posts
           WHERE feed_id = ? AND post_uri NOT IN (${keepPlaceholders})`,
        ).bind(feed.id, ...validRows.map((row) => row.post.uri)),
      );
    } else {
      batchStmts.push(
        env.DB.prepare("DELETE FROM feed_ranked_posts WHERE feed_id = ?").bind(feed.id),
      );
    }

    try {
      const results = await env.DB.batch(batchStmts);
      for (const r of results) await recordD1Meta(env, r.meta, 1);
    } catch {
      // Pre-migration fallback without author_did / score_breakdown_json columns.
      // Keep legacy rows in sync while avoiding a full delete/reinsert when possible.
      const legacyBatch: D1PreparedStatement[] = validRows.map((row) =>
        env.DB.prepare(
          `INSERT INTO feed_ranked_posts (feed_id, post_uri, rank, final_score, quality_score, computed_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(feed_id, post_uri) DO UPDATE SET
             rank = excluded.rank,
             final_score = excluded.final_score,
             quality_score = excluded.quality_score,
             computed_at = excluded.computed_at
           WHERE feed_ranked_posts.rank IS NOT excluded.rank
              OR feed_ranked_posts.final_score IS NOT excluded.final_score
              OR feed_ranked_posts.quality_score IS NOT excluded.quality_score`,
        ).bind(feed.id, row.post.uri, row.rank, row.finalScore, row.qualityScore, computedAt),
      );
      if (validRows.length > 0) {
        const keepPlaceholders = validRows.map(() => "?").join(",");
        legacyBatch.push(
          env.DB.prepare(
            `DELETE FROM feed_ranked_posts
             WHERE feed_id = ? AND post_uri NOT IN (${keepPlaceholders})`,
          ).bind(feed.id, ...validRows.map((row) => row.post.uri)),
        );
      } else {
        legacyBatch.push(
          env.DB.prepare("DELETE FROM feed_ranked_posts WHERE feed_id = ?").bind(feed.id),
        );
      }
      await env.DB.batch(legacyBatch).catch(() => {});
    }

    console.log(
      `[feed-ranking] Feed "${feed.recordName}" (${mode}) — ${validRows.length} ranked posts written.`,
    );
  }
}
