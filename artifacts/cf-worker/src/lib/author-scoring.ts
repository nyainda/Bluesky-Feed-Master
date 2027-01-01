import { and, eq, lte, sql } from "drizzle-orm";
import { authorsTable, authorScoresTable, createDb, indexedPostsTable } from "../db";
import type { Env } from "../index";
import { computeAuthorScore } from "./scoring-formula";

const FORMULA_VERSION = "v1";
const RECALC_COOLDOWN_MS = 2 * 60 * 1000;
const MAX_RECALC_ATTEMPTS = 20;

export async function markAuthorDirty(env: Env, did: string): Promise<void> {
  await batchMarkAuthorsDirty(env, [did]);
}

/**
 * Mark multiple authors dirty in chunked D1 batches (max 50 statements per batch).
 *
 * Debounce repeated notifications: once an author is already queued, another
 * indexed post does not need another authors-row write. Scoring reads the
 * latest indexed_posts aggregates when the queued author is processed.
 */
export async function batchMarkAuthorsDirty(env: Env, dids: string[]): Promise<void> {
  if (dids.length === 0) return;
  const uniqueDids = [...new Set(dids)];
  const nowIso = new Date().toISOString();
  const CHUNK = 50;

  for (let i = 0; i < uniqueDids.length; i += CHUNK) {
    const chunk = uniqueDids.slice(i, i + CHUNK);
    await env.DB.batch(
      chunk.map((did) =>
        env.DB.prepare(
          `INSERT INTO authors (did, needs_recalc, recalc_attempts, next_recalc_at, updated_at)
           VALUES (?, 1, 0, ?, ?)
           ON CONFLICT(did) DO UPDATE SET
             needs_recalc = 1,
             next_recalc_at = excluded.next_recalc_at,
             updated_at = excluded.updated_at
           WHERE authors.needs_recalc = 0`,
        ).bind(did, nowIso, nowIso),
      ),
    );
  }
}

/**
 * Recalculate scores for dirty authors using idx_indexed_posts_author (index lookup,
 * no full-table scans) and batch the resulting author_scores + authors updates.
 */
export async function runAuthorScoring(env: Env, batchSize = 20): Promise<void> {
  const db = createDb(env.DB);
  const nowIso = new Date().toISOString();

  const dirtyAuthors = await db
    .select({ did: authorsTable.did, recalcAttempts: authorsTable.recalcAttempts })
    .from(authorsTable)
    .where(and(eq(authorsTable.needsRecalc, true), lte(authorsTable.nextRecalcAt, nowIso)))
    .limit(batchSize);

  if (dirtyAuthors.length === 0) {
    console.log("[author-scoring] No dirty authors to process.");
    return;
  }

  const activeDids: string[] = [];
  const exhaustedDids: string[] = [];

  for (const row of dirtyAuthors) {
    if (row.recalcAttempts >= MAX_RECALC_ATTEMPTS) exhaustedDids.push(row.did);
    else activeDids.push(row.did);
  }

  const writeStmts: D1PreparedStatement[] = [];

  for (const did of exhaustedDids) {
    writeStmts.push(
      env.DB.prepare("UPDATE authors SET needs_recalc = 0, updated_at = ? WHERE did = ?").bind(
        nowIso,
        did,
      ),
    );
  }

  // Fetch aggregated author metrics in ONE single grouped SQL query instead of N round trips!
  if (activeDids.length > 0) {
    const placeholders = activeDids.map(() => "?").join(",");
    try {
      const aggRes = await env.DB.prepare(
        `SELECT
           author AS did,
           COUNT(*) AS post_count,
           COALESCE(SUM(likes), 0) AS total_likes,
           COALESCE(SUM(reposts), 0) AS total_reposts,
           COALESCE(SUM(replies), 0) AS total_replies
         FROM indexed_posts
         WHERE author IN (${placeholders})
         GROUP BY author`,
      )
        .bind(...activeDids)
        .all<{
          did: string;
          post_count: number;
          total_likes: number;
          total_reposts: number;
          total_replies: number;
        }>();

      const aggMap = new Map((aggRes.results ?? []).map((r) => [r.did, r]));

      for (const did of activeDids) {
        const agg = aggMap.get(did);
        const postCount = Number(agg?.post_count ?? 0);
        const totalLikes = Number(agg?.total_likes ?? 0);
        const totalReposts = Number(agg?.total_reposts ?? 0);
        const totalReplies = Number(agg?.total_replies ?? 0);
        const score = Math.round(
          computeAuthorScore({ postCount, totalLikes, totalReposts, totalReplies }),
        );

        writeStmts.push(
          env.DB.prepare(
            `INSERT INTO author_scores (did, score, post_count, total_likes, total_reposts, total_replies, formula_version, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(did) DO UPDATE SET
               score = excluded.score,
               post_count = excluded.post_count,
               total_likes = excluded.total_likes,
               total_reposts = excluded.total_reposts,
               total_replies = excluded.total_replies,
               formula_version = excluded.formula_version,
               updated_at = excluded.updated_at`,
          ).bind(
            did,
            score,
            postCount,
            totalLikes,
            totalReposts,
            totalReplies,
            FORMULA_VERSION,
            nowIso,
          ),
        );

        writeStmts.push(
          env.DB.prepare(
            `UPDATE authors SET needs_recalc = 0, recalc_attempts = 0, last_scored_at = ?, updated_at = ? WHERE did = ?`,
          ).bind(nowIso, nowIso, did),
        );
      }
    } catch (err) {
      const nextAttemptAt = new Date(Date.now() + RECALC_COOLDOWN_MS).toISOString();
      for (const did of activeDids) {
        writeStmts.push(
          env.DB.prepare(
            `UPDATE authors SET recalc_attempts = recalc_attempts + 1, next_recalc_at = ?, updated_at = ? WHERE did = ?`,
          ).bind(nextAttemptAt, nowIso, did),
        );
      }
      console.error("[author-scoring] Grouped query failed:", err);
    }
  }

  if (writeStmts.length > 0) {
    const CHUNK = 50;
    for (let i = 0; i < writeStmts.length; i += CHUNK) {
      await env.DB.batch(writeStmts.slice(i, i + CHUNK));
    }
  }

  console.log(`[author-scoring] Updated ${activeDids.length} authors in 1 grouped read + batch`);
}
