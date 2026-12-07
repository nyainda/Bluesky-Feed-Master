import { eq } from "drizzle-orm";
import { createDb, feedsTable, keywordsTable } from "../db";
import { batchMarkAuthorsDirty } from "./author-scoring";
import { getAuthenticatedAgent } from "./bsky-session";
import { recordD1Meta, refreshFeedStatsCache } from "./d1-metrics";
import {
  clampPostTimestamp,
  evaluateFeedMatch,
  extractPostFeatures,
  parseFeedFilterConfig,
  type CompiledFeedRule,
} from "./feed-rules";
import type { Env } from "../index";

export type FeedIndexResult = {
  feed: string;
  keywords: number;
  indexed: number;
  skipped: number;
  errors: string[];
};

/**
 * Search-API & List/Author indexer — supplemental backfill pass.
 *
 * Uses cached Bluesky JWT session (`getAuthenticatedAgent`), batched D1 writes to
 * both `indexed_posts` and normalized `post_tags`, and enforces feed filter rules.
 */
export async function runIndexer(
  env: Env,
  options?: { maxFeeds?: number },
): Promise<FeedIndexResult[]> {
  const db = createDb(env.DB);

  const allActiveFeeds = await db
    .select()
    .from(feedsTable)
    .where(eq(feedsTable.isActive, true));

  if (allActiveFeeds.length === 0) {
    console.log("[indexer] No active feeds — skipping.");
    return [];
  }

  const maxFeeds = options?.maxFeeds ?? 1;
  let feeds = allActiveFeeds;

  if (maxFeeds < allActiveFeeds.length) {
    const idxRow = await env.DB.prepare(
      "SELECT value FROM cron_settings WHERE key = 'indexer_feed_cursor'",
    ).first<{ value: string }>();
    const currentIdx = parseInt(idxRow?.value ?? "0", 10) || 0;
    const safeIdx = currentIdx % allActiveFeeds.length;
    const nextIdx = (safeIdx + maxFeeds) % allActiveFeeds.length;

    feeds = allActiveFeeds.slice(safeIdx, safeIdx + maxFeeds);
    if (feeds.length < maxFeeds) {
      feeds = [...feeds, ...allActiveFeeds.slice(0, maxFeeds - feeds.length)];
    }

    await env.DB.prepare(
      "INSERT INTO cron_settings (key, value) VALUES ('indexer_feed_cursor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
    )
      .bind(String(nextIdx))
      .run()
      .catch(() => {});
  }

  const allKeywordRows = await db.select().from(keywordsTable);
  const keywordsByFeed = new Map<number, Array<{ keyword: string; kind: string }>>();
  for (const row of allKeywordRows) {
    if (!keywordsByFeed.has(row.feedId)) keywordsByFeed.set(row.feedId, []);
    keywordsByFeed.get(row.feedId)!.push({
      keyword: row.keyword,
      kind: row.kind ?? "include",
    });
  }

  const agent = await getAuthenticatedAgent(env);
  const allResults: FeedIndexResult[] = [];
  let anyIndexed = false;

  for (let feedIdx = 0; feedIdx < feeds.length; feedIdx++) {
    const feed = feeds[feedIdx];
    const kwRows = keywordsByFeed.get(feed.id) ?? [];
    const includeKeywords = kwRows
      .filter((k) => k.kind !== "exclude" && k.kind !== "author")
      .map((k) => k.keyword.toLowerCase().trim())
      .filter(Boolean);
    const excludeFromKw = kwRows
      .filter((k) => k.kind === "exclude")
      .map((k) => k.keyword.toLowerCase().trim())
      .filter(Boolean);
    const allowedFromKw = kwRows
      .filter((k) => k.kind === "author")
      .map((k) => k.keyword.trim())
      .filter(Boolean);

    const config = parseFeedFilterConfig(feed.filterConfigJson);
    const compiledRule: CompiledFeedRule = {
      feedId: feed.id,
      recordName: feed.recordName,
      includeKeywords,
      excludeKeywords: [...new Set([...excludeFromKw, ...config.excludeKeywords])],
      allowedAuthorsSet: new Set([...config.allowedAuthors, ...allowedFromKw]),
      blockedAuthorsSet: new Set(config.blockedAuthors),
      config,
    };

    if (includeKeywords.length === 0 && compiledRule.allowedAuthorsSet.size === 0) {
      allResults.push({ feed: feed.recordName, keywords: 0, indexed: 0, skipped: 0, errors: [] });
      continue;
    }

    let feedIndexed = 0;
    let feedSkipped = 0;
    const feedErrors: string[] = [];
    const algoTag = feed.recordName;
    const nowIso = new Date().toISOString();

    // Pick up to 4 keywords per feed tick to stay comfortably within subrequest/CPU budgets
    const kwSlice = includeKeywords.slice(0, maxFeeds === Infinity ? 12 : 4);
    const collectedPosts = new Map<string, (typeof searchPostsType)[number]>();
    let searchPostsType: Awaited<ReturnType<typeof agent.app.bsky.feed.searchPosts>>["data"]["posts"] = [];

    for (const keyword of kwSlice) {
      try {
        const res = await agent.app.bsky.feed.searchPosts({ q: keyword, limit: 25, sort: "latest" });
        for (const p of res.data.posts) {
          collectedPosts.set(p.uri, p);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        feedErrors.push(`search("${keyword}"): ${msg}`);
      }
    }

    // Also pull recent posts from curated author allowlist if configured
    for (const actor of [...compiledRule.allowedAuthorsSet].slice(0, 3)) {
      try {
        const res = await agent.getAuthorFeed({ actor, limit: 15, filter: "posts_no_replies" });
        for (const item of res.data.feed) {
          collectedPosts.set(item.post.uri, item.post);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        feedErrors.push(`authorFeed("${actor}"): ${msg}`);
      }
    }

    const writeStmts: D1PreparedStatement[] = [];
    const dirtyAuthors: string[] = [];

    for (const post of collectedPosts.values()) {
      const record = post.record as Record<string, unknown> & { text?: string; createdAt?: string };
      const postText = record?.text ?? "";
      const trimmed = postText.trim();
      const features = extractPostFeatures(record);

      // Apply feed's exclude/media/lang/author filters (skip if author explicitly allowlisted without keywords)
      if (
        !evaluateFeedMatch(
          postText.toLowerCase(),
          trimmed.length,
          post.author.did,
          features,
          compiledRule,
        )
      ) {
        feedSkipped++;
        continue;
      }

      const postCreatedAt = clampPostTimestamp(record?.createdAt, nowIso);

      writeStmts.push(
        env.DB.prepare(
          `INSERT INTO indexed_posts
             (uri, cid, author, text, algo_tags, indexed_at, likes, reposts, replies, quotes, langs, has_media, has_alt_text, is_reply, link_domains, word_count, hashtag_count, root_uri, engagement_synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(uri) DO UPDATE SET
             likes = MAX(likes, excluded.likes),
             reposts = MAX(reposts, excluded.reposts),
             replies = MAX(replies, excluded.replies),
             quotes = MAX(quotes, excluded.quotes),
             engagement_synced_at = excluded.engagement_synced_at`,
        ).bind(
          post.uri,
          post.cid,
          post.author.did,
          postText,
          algoTag,
          postCreatedAt,
          post.likeCount ?? 0,
          post.repostCount ?? 0,
          post.replyCount ?? 0,
          post.quoteCount ?? 0,
          features.langs,
          features.hasMedia,
          features.hasAltText,
          features.isReply,
          features.linkDomains,
          features.wordCount,
          features.hashtagCount,
          features.rootUri,
          nowIso,
        ),
      );

      writeStmts.push(
        env.DB.prepare(
          "INSERT OR IGNORE INTO post_tags (uri, tag, indexed_at) VALUES (?, ?, ?)",
        ).bind(post.uri, algoTag, postCreatedAt),
      );

      dirtyAuthors.push(post.author.did);
      feedIndexed++;
    }

    if (writeStmts.length > 0) {
      const CHUNK = 90;
      try {
        for (let i = 0; i < writeStmts.length; i += CHUNK) {
          const results = await env.DB.batch(writeStmts.slice(i, i + CHUNK));
          for (const r of results) await recordD1Meta(env, r.meta, 1);
        }
        anyIndexed = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        feedErrors.push(`batchInsert: ${msg}`);
      }
    }

    if (dirtyAuthors.length > 0) {
      await batchMarkAuthorsDirty(env, dirtyAuthors).catch(() => {});
    }

    allResults.push({
      feed: feed.recordName,
      keywords: includeKeywords.length,
      indexed: feedIndexed,
      skipped: feedSkipped,
      errors: feedErrors,
    });
  }

  if (anyIndexed) {
    await refreshFeedStatsCache(env).catch(() => {});
  }

  return allResults;
}

/**
 * Daily cleanup — deletes posts & tags older than 7 days using indexed_at index
 * in bounded chunks so cleanup never trips D1 write caps.
 */
export async function runCleanup(env: Env): Promise<void> {
  const cutoffIso = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const interactionCutoffIso = new Date(Date.now() - 14 * 86_400_000).toISOString();

  const tagRes = await env.DB.prepare(
    `DELETE FROM post_tags WHERE rowid IN (
       SELECT rowid FROM post_tags WHERE indexed_at < ? LIMIT 2500
     )`,
  )
    .bind(cutoffIso)
    .run()
    .catch(() => null);

  const postRes = await env.DB.prepare(
    `DELETE FROM indexed_posts WHERE id IN (
       SELECT id FROM indexed_posts WHERE indexed_at < ? LIMIT 2500
     )`,
  )
    .bind(cutoffIso)
    .run()
    .catch(() => null);

  await env.DB.prepare(
    `DELETE FROM feed_interactions WHERE id IN (
       SELECT id FROM feed_interactions WHERE created_at < ? LIMIT 1000
     )`,
  )
    .bind(interactionCutoffIso)
    .run()
    .catch(() => {});

  await refreshFeedStatsCache(env).catch(() => {});

  console.log(
    `[cleanup] Deleted old tags=${tagRes?.meta?.changes ?? 0}, posts=${postRes?.meta?.changes ?? 0}`,
  );
}
