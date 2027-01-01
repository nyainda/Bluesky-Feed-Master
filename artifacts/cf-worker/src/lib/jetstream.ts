/**
 * Jetstream Indexer — CPU-optimized AT Protocol firehose consumer.
 *
 * Free-tier optimization:
 *   1. Pre-parse filter: tests raw WebSocket JSON strings against a single
 *      compiled regex & `"operation":"create"` check BEFORE calling JSON.parse(),
 *      skipping >99% of firehose events with zero object allocation (<2ms CPU).
 *   2. Normalized post_tags writes: eliminates SELECT-before-INSERT round trips
 *      and prevents >100 SQL bound-parameter errors during burst matches.
 *   3. Evaluates rich FeedFilterConfig rules (exclude keywords, languages,
 *      media-only, alt-text, reply toggle, author allowlist/blocklist).
 */

import type { Env } from "../index";
import { createDb, feedsTable, keywordsTable } from "../db";
import { eq } from "drizzle-orm";
import { batchMarkAuthorsDirty } from "./author-scoring";
import { enqueueFollowItems, ensureFollowQueueTable } from "./scheduled-follow";
import { recordD1Meta, refreshFeedStatsCache } from "./d1-metrics";
import {
  clampPostTimestamp,
  compileRegexPatterns,
  evaluateFeedMatch,
  extractPostFeatures,
  parseFeedFilterConfig,
  type CompiledFeedRule,
  type ExtractedPostFeatures,
} from "./feed-rules";

const MAX_AUTHORS_PER_TICK = 25;
const JETSTREAM_URL = "wss://jetstream2.us-east.bsky.network/subscribe";
const COLLECT_MS = 12_000; // 12s window keeps burst CPU & memory safely under free-tier caps
const MAX_EVENTS = 10_000;

type JetstreamEvent = {
  did: string;
  time_us: number;
  kind: string;
  commit?: {
    operation: string;
    collection: string;
    rkey: string;
    cid: string;
    record?: Record<string, unknown> & {
      $type?: string;
      text?: string;
      createdAt?: string;
      langs?: string[];
      subject?: string;
    };
  };
};

export async function runJetstreamIndexer(
  env: Env,
): Promise<{ indexed: number; matched: number; events: number; newFollowers: number; authorsQueued: number }> {
  const db = createDb(env.DB);

  // ── Phase 1: Load active feeds & keyword/filter rules ──────────────────────
  const feeds = await db.select().from(feedsTable).where(eq(feedsTable.isActive, true));
  const allKeywords = await db.select().from(keywordsTable);

  const includeByFeed = new Map<number, string[]>();
  const excludeByFeed = new Map<number, string[]>();
  const authorsByFeed = new Map<number, string[]>();

  for (const kw of allKeywords) {
    const val = kw.keyword.toLowerCase().trim();
    if (!val) continue;
    const kind = kw.kind ?? "include";
    if (kind === "exclude") {
      if (!excludeByFeed.has(kw.feedId)) excludeByFeed.set(kw.feedId, []);
      excludeByFeed.get(kw.feedId)!.push(val);
    } else if (kind === "author") {
      if (!authorsByFeed.has(kw.feedId)) authorsByFeed.set(kw.feedId, []);
      authorsByFeed.get(kw.feedId)!.push(kw.keyword.trim());
    } else {
      if (!includeByFeed.has(kw.feedId)) includeByFeed.set(kw.feedId, []);
      includeByFeed.get(kw.feedId)!.push(val);
    }
  }

  const compiledRules: CompiledFeedRule[] = [];
  const allPreFilterTerms = new Set<string>();

  for (const feed of feeds) {
    const config = parseFeedFilterConfig(feed.filterConfigJson);
    const inc = includeByFeed.get(feed.id) ?? [];
    const exc = [...new Set([...(excludeByFeed.get(feed.id) ?? []), ...config.excludeKeywords])];
    const allowed = new Set<string>([...config.allowedAuthors, ...(authorsByFeed.get(feed.id) ?? [])]);
    const blocked = new Set<string>(config.blockedAuthors);
    const compiledRegexes = compileRegexPatterns(config.regexPatterns);

    if (
      inc.length === 0 &&
      allowed.size === 0 &&
      config.includeDomains.length === 0 &&
      compiledRegexes.length === 0
    ) {
      continue;
    }

    for (const k of inc) allPreFilterTerms.add(k);
    for (const a of allowed) allPreFilterTerms.add(a);
    for (const d of config.includeDomains) allPreFilterTerms.add(d);

    compiledRules.push({
      feedId: feed.id,
      recordName: feed.recordName,
      includeKeywords: inc,
      excludeKeywords: exc,
      compiledRegexes,
      allowedAuthorsSet: allowed,
      blockedAuthorsSet: blocked,
      config,
    });
  }

  const publisherDid = env.FEEDGEN_PUBLISHER_DID ?? "";

  if (compiledRules.length === 0 && !publisherDid) {
    console.log("[jetstream] No active rules and no publisher DID — skipping.");
    return { indexed: 0, matched: 0, events: 0, newFollowers: 0, authorsQueued: 0 };
  }

  // Build single compiled regex for pre-parse rejection
  const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const preFilterTerms = [...allPreFilterTerms].filter((t) => t.length > 0);
  const hasAnyRegexRules = compiledRules.some((r) => (r.compiledRegexes?.length ?? 0) > 0);
  const quickTestRegex = hasAnyRegexRules
    ? null
    : preFilterTerms.length > 0
      ? new RegExp(preFilterTerms.map(escapeRegex).join("|"), "i")
      : null;

  // ── Phase 2: Load stored cursor (snap to live if older than 30 min) ────────
  const cursorRow = await env.DB.prepare("SELECT value FROM cron_settings WHERE key = 'jetstream_cursor'")
    .first<{ value: string }>();
  let cursor = cursorRow?.value ?? null;
  if (cursor) {
    const cursorMs = Number(cursor) / 1_000;
    if (!Number.isFinite(cursorMs) || Date.now() - cursorMs > 30 * 60_000) {
      cursor = null;
    }
  }

  // ── Phase 3: Collect WebSocket stream with pre-parse filtering ─────────────
  const url = new URL(JETSTREAM_URL);
  url.searchParams.append("wantedCollections", "app.bsky.feed.post");
  if (publisherDid) {
    url.searchParams.append("wantedCollections", "app.bsky.graph.follow");
  }
  if (cursor) url.searchParams.set("cursor", cursor);

  let totalEvents = 0;
  let lastRawMessage: string | null = null;
  const candidatePostEvents: JetstreamEvent[] = [];
  const candidateFollowEvents: JetstreamEvent[] = [];

  try {
    const ws = new WebSocket(url.toString());

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        resolve();
      }, COLLECT_MS);

      ws.addEventListener("message", (evt) => {
        const raw = typeof evt.data === "string" ? evt.data : "";
        if (!raw) return;

        totalEvents++;
        lastRawMessage = raw;

        // Pre-parse fast reject: skip deletes, updates, identity/account events in C++ substring scan
        if (raw.includes('"operation":"create"')) {
          if (
            raw.includes('"app.bsky.feed.post"') &&
            (hasAnyRegexRules || (quickTestRegex && quickTestRegex.test(raw)))
          ) {
            try {
              const parsed = JSON.parse(raw) as JetstreamEvent;
              if (parsed.kind === "commit") candidatePostEvents.push(parsed);
            } catch { /* ignore malformed JSON */ }
          } else if (
            publisherDid &&
            raw.includes('"app.bsky.graph.follow"') &&
            raw.includes(publisherDid)
          ) {
            try {
              const parsed = JSON.parse(raw) as JetstreamEvent;
              if (parsed.kind === "commit") candidateFollowEvents.push(parsed);
            } catch { /* ignore malformed JSON */ }
          }
        }

        if (totalEvents >= MAX_EVENTS) {
          clearTimeout(timer);
          try { ws.close(); } catch { /* ignore */ }
          resolve();
        }
      });

      ws.addEventListener("close", () => { clearTimeout(timer); resolve(); });
      ws.addEventListener("error", () => { clearTimeout(timer); resolve(); });
    });
  } catch (err) {
    console.error("[jetstream] WebSocket connection failed:", err);
    return { indexed: 0, matched: 0, events: 0, newFollowers: 0, authorsQueued: 0 };
  }

  let lastTimeUs: number | null = null;
  if (lastRawMessage) {
    try {
      const parsedLast = JSON.parse(lastRawMessage) as { time_us?: number };
      if (typeof parsedLast.time_us === "number") lastTimeUs = parsedLast.time_us;
    } catch { /* ignore */ }
  }

  console.log(
    `[jetstream] Collected ${totalEvents} events → ${candidatePostEvents.length} candidate posts (cursor=${cursor ? "stored" : "latest"})`,
  );

  if (totalEvents === 0) {
    await env.DB.prepare(
      "INSERT INTO cron_settings (key, value) VALUES ('jetstream_last_run', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
    )
      .bind(new Date().toISOString())
      .run()
      .catch(() => {});
    return { indexed: 0, matched: 0, events: 0, newFollowers: 0, authorsQueued: 0 };
  }

  // ── Phase 4a: Evaluate rich rules on candidate posts ───────────────────────
  type MatchedPost = {
    uri: string;
    cid: string;
    author: string;
    text: string;
    createdAt: string;
    algoTags: Set<string>;
    features: ExtractedPostFeatures;
  };

  const matchedByUri = new Map<string, MatchedPost>();

  for (const event of candidatePostEvents) {
    const commit = event.commit;
    if (
      commit?.operation !== "create" ||
      commit?.collection !== "app.bsky.feed.post" ||
      commit?.record?.$type !== "app.bsky.feed.post"
    ) {
      continue;
    }

    const record = commit.record;
    const text = record?.text;
    if (!text) continue;

    const trimmed = text.trim();
    const textTrimLen = trimmed.length;
    if (textTrimLen < 10) continue;

    // Anti-hashtag-spam guard
    const wordCount = trimmed.split(/\s+/).length;
    const hashtagCount = (text.match(/#\w+/g) ?? []).length;
    if (wordCount > 2 && hashtagCount / wordCount > 0.6) continue;

    const textLower = text.toLowerCase();

    // Cheap text/author gate before extracting facets, embeds, languages and reply
    // metadata. Domain-only rules remain candidates because their match depends
    // on link facets/embed data that is only available after feature extraction.
    const candidateRules = compiledRules.filter((rule) => {
      if (rule.allowedAuthorsSet.has(event.did)) return true;
      if (rule.config.includeDomains.length > 0) return true;
      if (rule.includeKeywords.some((kw) => textLower.includes(kw) || textLower.includes(`#${kw}`))) {
        return true;
      }
      return (rule.compiledRegexes ?? []).some((rx) => rx.test(textLower));
    });

    if (candidateRules.length === 0) continue;

    const features = extractPostFeatures(record);
    const matchingTags = new Set<string>();

    for (const rule of candidateRules) {
      if (evaluateFeedMatch(textLower, textTrimLen, event.did, features, rule)) {
        matchingTags.add(rule.recordName);
      }
    }

    if (matchingTags.size === 0) continue;

    const uri = `at://${event.did}/app.bsky.feed.post/${commit.rkey}`;
    const existing = matchedByUri.get(uri);
    if (existing) {
      for (const tag of matchingTags) existing.algoTags.add(tag);
    } else {
      const eventIso = new Date(Math.round(event.time_us / 1_000)).toISOString();
      matchedByUri.set(uri, {
        uri,
        cid: commit.cid,
        author: event.did,
        text,
        createdAt: clampPostTimestamp(record.createdAt, eventIso),
        algoTags: matchingTags,
        features,
      });
    }
  }

  const matched = matchedByUri.size;

  // ── Phase 4b: Extract new followers targeting our DID ──────────────────────
  const newFollowerDids: string[] = [];
  if (publisherDid) {
    for (const event of candidateFollowEvents) {
      if (
        event.commit?.operation !== "create" ||
        event.commit?.collection !== "app.bsky.graph.follow" ||
        event.commit?.record?.$type !== "app.bsky.graph.follow"
      ) {
        continue;
      }
      if (event.commit.record?.subject !== publisherDid) continue;
      if (event.did === publisherDid) continue;
      newFollowerDids.push(event.did);
    }
  }

  // ── Phase 5a: Batched writes to indexed_posts + post_tags (NO pre-SELECT) ──
  // Do not advance the shared cursor if any downstream persistence step fails;
  // replaying the same events is safe because writes/queues are idempotent.
  let cursorSafe = true;
  let indexed = 0;
  const now = new Date().toISOString();
  let indexedWritesComplete = false;
  let persistedChanges = false;
  const matchedPosts = [...matchedByUri.values()];

  if (matchedPosts.length > 0) {
    const allStmts: D1PreparedStatement[] = [];

    for (const post of matchedPosts) {
      const postCreatedAt = post.createdAt ?? now;
      const tagsCsv = [...post.algoTags].join(",");

      allStmts.push(
        env.DB.prepare(
          `INSERT INTO indexed_posts
             (uri, cid, author, text, algo_tags, indexed_at, likes, reposts, replies, quotes,
              langs, has_media, has_alt_text, is_reply, link_domains, word_count, hashtag_count, root_uri)
           VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(uri) DO UPDATE SET
             langs = CASE WHEN langs = '' THEN excluded.langs ELSE langs END,
             has_media = MAX(has_media, excluded.has_media),
             has_alt_text = MAX(has_alt_text, excluded.has_alt_text),
             link_domains = CASE WHEN link_domains = '' THEN excluded.link_domains ELSE link_domains END
           WHERE
             (langs = '' AND excluded.langs != '') OR
             has_media < excluded.has_media OR
             has_alt_text < excluded.has_alt_text OR
             (link_domains = '' AND excluded.link_domains != '')`,
        ).bind(
          post.uri,
          post.cid,
          post.author,
          post.text,
          tagsCsv,
          postCreatedAt,
          post.features.langs,
          post.features.hasMedia,
          post.features.hasAltText,
          post.features.isReply,
          post.features.linkDomains,
          post.features.wordCount,
          post.features.hashtagCount,
          post.features.rootUri,
        ),
      );

      for (const tag of post.algoTags) {
        allStmts.push(
          env.DB.prepare(
            "INSERT OR IGNORE INTO post_tags (uri, tag, indexed_at) VALUES (?, ?, ?)",
          ).bind(post.uri, tag, postCreatedAt),
        );
      }
    }

    const CHUNK = 90;
    try {
      for (let i = 0; i < allStmts.length; i += CHUNK) {
        const res = await env.DB.batch(allStmts.slice(i, i + CHUNK));
        let rowsRead = 0;
        let rowsWritten = 0;

        for (let j = 0; j < res.length; j++) {
          const meta = res[j].meta;
          rowsRead += Number(meta?.rows_read ?? 0);
          rowsWritten += Number(meta?.rows_written ?? 0);

          const changed = Number(meta?.changes ?? 0) > 0;
          if (changed) persistedChanges = true;

        }

        // One telemetry upsert per D1 batch instead of one per statement.
        await recordD1Meta(env, { rows_read: rowsRead, rows_written: rowsWritten }, res.length);
      }
      indexed = matchedPosts.length;
      indexedWritesComplete = true;
    } catch (err) {
      cursorSafe = false;
      console.error("[jetstream] Batch insert failed:", err);
    }
  }

  // Mark all matched authors after the indexed-post batches complete. This is
  // replay-safe: if this write fails, the cursor stays put and the next run retries
  // author marking even though indexed_posts is already unchanged.
  if (indexedWritesComplete && matchedPosts.length > 0) {
    try {
      const authors = [...new Set(matchedPosts.map((post) => post.author))];
      await batchMarkAuthorsDirty(env, authors);
    } catch (err) {
      cursorSafe = false;
      console.error("[jetstream] Failed to mark authors dirty:", err);
    }
  }

  // ── Phase 5b: Queue new followers for follow-back ──────────────────────────
  let newFollowers = 0;
  if (newFollowerDids.length > 0) {
    try {
      await ensureFollowQueueTable(env);
      const uniqueFollowers = [...new Set(newFollowerDids)];
      // Keep each lookup below D1's bound-parameter ceiling, but process every
      // follower rather than silently dropping everyone after the first 40.
      for (let i = 0; i < uniqueFollowers.length; i += 40) {
        const chunk = uniqueFollowers.slice(i, i + 40);
        const placeholders = chunk.map(() => "?").join(",");
        const existingRows = await env.DB.prepare(
          `SELECT did FROM auto_follow_queue WHERE did IN (${placeholders})
           UNION
           SELECT did FROM auto_follow_log WHERE did IN (${placeholders})`,
        )
          .bind(...chunk, ...chunk)
          .all<{ did: string }>();

        const alreadyTracked = new Set((existingRows.results ?? []).map((r) => r.did));
        const toQueue = chunk.filter((d) => !alreadyTracked.has(d));

        if (toQueue.length > 0) {
          await env.DB.batch(
            toQueue.map((did) =>
              env.DB.prepare(
                `INSERT INTO auto_follow_queue (did, handle, followers_count, market)
                 VALUES (?, '', 0, 'jetstream')
                 ON CONFLICT(did) DO NOTHING`,
              ).bind(did),
            ),
          );
          newFollowers += toQueue.length;
        }
      }
    } catch (err) {
      cursorSafe = false;
      console.error("[jetstream] Failed to queue followers:", err);
    }
  }

  // ── Phase 5c: Queue matched post authors for auto-follow ───────────────────
  let authorsQueued = 0;
  if (matchedPosts.length > 0) {
    try {
      const autoFollowRow = await env.DB.prepare(
        "SELECT value FROM cron_settings WHERE key = 'auto_follow_enabled'",
      ).first<{ value: string }>();

      if (autoFollowRow?.value === "1") {
        const candidateDids = [...new Set(matchedPosts.map((p) => p.author))]
          .filter((did) => did !== publisherDid)
          .slice(0, MAX_AUTHORS_PER_TICK);

        if (candidateDids.length > 0) {
          await ensureFollowQueueTable(env);
          const placeholders = candidateDids.map(() => "?").join(",");
          const existingRows = await env.DB.prepare(
            `SELECT did FROM auto_follow_queue WHERE did IN (${placeholders})
             UNION
             SELECT did FROM auto_follow_log WHERE did IN (${placeholders})`,
          )
            .bind(...candidateDids, ...candidateDids)
            .all<{ did: string }>();

          const alreadyTracked = new Set((existingRows.results ?? []).map((r) => r.did));
          const toQueue = candidateDids.filter((did) => !alreadyTracked.has(did));

          if (toQueue.length > 0) {
            const result = await enqueueFollowItems(
              env,
              toQueue.map((did) => ({
                did,
                handle: "",
                followersCount: -1,
                market: "jetstream",
              })),
            );
            authorsQueued = result.enqueued;
          }
        }
      }
    } catch (err) {
      cursorSafe = false;
      console.error("[jetstream] Failed to queue post authors for follow:", err);
    }
  }

  // ── Phase 6: Persist cursor + telemetry + refresh stats cache ──────────────
  const saveStmts = [
    env.DB.prepare(
      "INSERT INTO cron_settings (key, value) VALUES ('jetstream_last_indexed', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
    ).bind(String(indexed)),
    env.DB.prepare(
      "INSERT INTO cron_settings (key, value) VALUES ('jetstream_last_events', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
    ).bind(String(totalEvents)),
    env.DB.prepare(
      "INSERT INTO cron_settings (key, value) VALUES ('jetstream_last_followers', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
    ).bind(String(newFollowers)),
    env.DB.prepare(
      "INSERT INTO cron_settings (key, value) VALUES ('jetstream_last_authors_queued', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
    ).bind(String(authorsQueued)),
    env.DB.prepare(
      "INSERT INTO cron_settings (key, value) VALUES ('jetstream_last_run', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
    ).bind(new Date().toISOString()),
  ];

  if (lastTimeUs !== null && cursorSafe) {
    saveStmts.push(
      env.DB.prepare(
        "INSERT INTO cron_settings (key, value) VALUES ('jetstream_cursor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
      ).bind(String(lastTimeUs)),
    );
  }
  await env.DB.batch(saveStmts).catch(() => {});

  if (persistedChanges) {
    await refreshFeedStatsCache(env).catch(() => {});
  }

  console.log(
    `[jetstream] Done — ${indexed} indexed, ${matched} matched, ${totalEvents} events, ${newFollowers} followers, ${authorsQueued} authors queued`,
  );
  return { indexed, matched, events: totalEvents, newFollowers, authorsQueued };
}
