import { Hono } from "hono";
import { eq, and } from "drizzle-orm";
import {
  createDb,
  feedsTable,
  keywordsTable,
  indexedPostsTable,
  feedRankedPostsTable,
} from "../db";
import { getAgentForTenant, getPublicAgent } from "../lib/bsky-session";
import { getFeedStatsCached, recordD1Meta, refreshFeedStatsCache } from "../lib/d1-metrics";
import {
  scoreFeedCandidates,
  type RankingCandidateRow,
} from "../lib/feed-ranking";
import {
  normalizeRankingMode,
  parseFeedFilterConfig,
  DEFAULT_FEED_FILTER_CONFIG,
  type FeedFilterConfig,
  type RankingMode,
} from "../lib/feed-rules";
import { getAuthContext, hasScope, type HonoAppEnv } from "../middleware/auth";

const route = new Hono<HonoAppEnv>();

function serializeFeed(
  feed: typeof feedsTable.$inferSelect,
  stats?: { postCount: number; postsLast1h?: number; postsLast24h?: number; lastIndexedAt: string | null },
) {
  return {
    ...feed,
    tenantId: feed.tenantId ?? "default",
    rankingMode: normalizeRankingMode(feed.rankingMode),
    filterConfig: parseFeedFilterConfig(feed.filterConfigJson),
    postCount: stats?.postCount ?? 0,
    postsLast1h: stats?.postsLast1h ?? 0,
    postsLast24h: stats?.postsLast24h ?? 0,
    lastIndexedAt: stats?.lastIndexedAt ?? null,
  };
}

function isMissingColumnError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur; depth++) {
    const msg = cur instanceof Error ? cur.message : String(cur);
    if (msg.includes("no such column")) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

async function getFeedWithCount(env: HonoAppEnv["Bindings"], id: number, tenantId?: string) {
  let feedRow: typeof feedsTable.$inferSelect | undefined;
  try {
    const db = createDb(env.DB);
    const rows = await db
      .select()
      .from(feedsTable)
      .where(
        tenantId && tenantId !== "default"
          ? and(eq(feedsTable.id, id), eq(feedsTable.tenantId, tenantId))
          : eq(feedsTable.id, id),
      );
    feedRow = rows[0];
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
    const legacy = await env.DB.prepare(
      `SELECT id, record_name AS recordName, display_name AS displayName, description, avatar_url AS avatarUrl,
              is_active AS isActive, published_at AS publishedAt, created_at AS createdAt, updated_at AS updatedAt
       FROM feeds WHERE id = ?`,
    )
      .bind(id)
      .first<Omit<typeof feedsTable.$inferSelect, "rankingMode" | "filterConfigJson" | "tenantId">>();
    if (legacy) {
      feedRow = {
        ...legacy,
        tenantId: "default",
        isActive: Boolean(legacy.isActive),
        rankingMode: "balanced",
        filterConfigJson: "{}",
      };
    }
  }
  if (!feedRow) return null;

  const statsList = await getFeedStatsCached(env);
  const stats = statsList.find((s) => s.feedId === id);
  return serializeFeed(feedRow, stats);
}

route.get("/feeds", async (c) => {
  const auth = getAuthContext(c);
  try {
    let feeds: Array<typeof feedsTable.$inferSelect> = [];
    try {
      const db = createDb(c.env.DB);
      const query = db.select().from(feedsTable);
      feeds =
        auth.role === "owner" && auth.tenantId === "default"
          ? await query.orderBy(feedsTable.createdAt)
          : await query.where(eq(feedsTable.tenantId, auth.tenantId)).orderBy(feedsTable.createdAt);
    } catch (err) {
      if (!isMissingColumnError(err)) throw err;
      const legacy = await c.env.DB.prepare(
        `SELECT id, record_name AS recordName, display_name AS displayName, description, avatar_url AS avatarUrl,
                is_active AS isActive, published_at AS publishedAt, created_at AS createdAt, updated_at AS updatedAt
         FROM feeds ORDER BY created_at ASC`,
      ).all<Omit<typeof feedsTable.$inferSelect, "rankingMode" | "filterConfigJson" | "tenantId">>();
      feeds = (legacy.results ?? []).map((r) => ({
        ...r,
        tenantId: "default",
        isActive: Boolean(r.isActive),
        rankingMode: "balanced",
        filterConfigJson: "{}",
      }));
    }

    const statsList = await getFeedStatsCached(c.env);
    const statsMap = new Map(statsList.map((s) => [s.feedId, s]));
    return c.json(feeds.map((f) => serializeFeed(f, statsMap.get(f.id))));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[feeds] list failed:", message);
    return c.json({ error: "Database error", message }, 500);
  }
});

route.post("/feeds", async (c) => {
  const auth = getAuthContext(c);
  if (!hasScope(auth, "feeds:write")) {
    return c.json({ error: "Forbidden", message: "feeds:write scope required" }, 403);
  }
  const db = createDb(c.env.DB);
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const recordName = String(body.recordName ?? "").trim().toLowerCase();
  const displayName = String(body.displayName ?? "").trim();
  if (!recordName || !displayName) {
    return c.json({ error: "recordName and displayName are required" }, 400);
  }
  if (!/^[a-z0-9-]+$/.test(recordName)) {
    return c.json({ error: "recordName must contain only lowercase letters, numbers, and hyphens" }, 400);
  }

  const rankingMode: RankingMode = normalizeRankingMode(body.rankingMode);

  const filterConfig = body.filterConfig
    ? parseFeedFilterConfig(JSON.stringify(body.filterConfig))
    : DEFAULT_FEED_FILTER_CONFIG;

  try {
    const [feed] = await db
      .insert(feedsTable)
      .values({
        tenantId: auth.tenantId,
        recordName,
        displayName,
        description: body.description ? String(body.description) : null,
        avatarUrl: body.avatarUrl ? String(body.avatarUrl) : null,
        rankingMode,
        filterConfigJson: JSON.stringify(filterConfig),
      })
      .returning();

    await refreshFeedStatsCache(c.env).catch(() => {});
    return c.json(serializeFeed(feed), 201);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return c.json({ error: msg.includes("UNIQUE") ? "A feed with this recordName already exists" : msg }, 400);
  }
});

route.get("/feeds/:id", async (c) => {
  const auth = getAuthContext(c);
  const id = parseInt(c.req.param("id"), 10);
  if (isNaN(id)) return c.json({ error: "Invalid feed ID" }, 400);
  const feed = await getFeedWithCount(
    c.env,
    id,
    auth.role === "owner" ? undefined : auth.tenantId,
  );
  if (!feed) return c.json({ error: "Feed not found" }, 404);
  return c.json(feed);
});

route.patch("/feeds/:id", async (c) => {
  const auth = getAuthContext(c);
  if (!hasScope(auth, "feeds:write")) {
    return c.json({ error: "Forbidden", message: "feeds:write scope required" }, 403);
  }
  const db = createDb(c.env.DB);
  const id = parseInt(c.req.param("id"), 10);
  if (isNaN(id)) return c.json({ error: "Invalid feed ID" }, 400);

  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const updates: Partial<typeof feedsTable.$inferInsert> = {};
  if (body.displayName != null) updates.displayName = String(body.displayName);
  if (body.description !== undefined) updates.description = body.description ? String(body.description) : null;
  if (body.isActive != null) updates.isActive = Boolean(body.isActive);
  if (body.avatarUrl !== undefined) updates.avatarUrl = body.avatarUrl ? String(body.avatarUrl) : null;
  if (body.rankingMode) {
    updates.rankingMode = normalizeRankingMode(body.rankingMode);
  }
  if (body.filterConfig && typeof body.filterConfig === "object") {
    const [existing] = await db.select().from(feedsTable).where(eq(feedsTable.id, id));
    if (!existing || (auth.role !== "owner" && existing.tenantId !== auth.tenantId)) {
      return c.json({ error: "Feed not found" }, 404);
    }
    const merged: FeedFilterConfig = {
      ...parseFeedFilterConfig(existing.filterConfigJson),
      ...(body.filterConfig as Partial<FeedFilterConfig>),
    };
    updates.filterConfigJson = JSON.stringify(parseFeedFilterConfig(JSON.stringify(merged)));
  }
  updates.updatedAt = new Date().toISOString();

  const whereClause =
    auth.role === "owner" ? eq(feedsTable.id, id) : and(eq(feedsTable.id, id), eq(feedsTable.tenantId, auth.tenantId));
  const [updated] = await db.update(feedsTable).set(updates).where(whereClause).returning();
  if (!updated) return c.json({ error: "Feed not found" }, 404);
  const feed = await getFeedWithCount(c.env, updated.id);
  return c.json(feed);
});

route.delete("/feeds/:id", async (c) => {
  const auth = getAuthContext(c);
  if (!hasScope(auth, "feeds:write")) {
    return c.json({ error: "Forbidden", message: "feeds:write scope required" }, 403);
  }
  const db = createDb(c.env.DB);
  const id = parseInt(c.req.param("id"), 10);
  if (isNaN(id)) return c.json({ error: "Invalid feed ID" }, 400);
  const whereClause =
    auth.role === "owner" ? eq(feedsTable.id, id) : and(eq(feedsTable.id, id), eq(feedsTable.tenantId, auth.tenantId));
  const [deleted] = await db.delete(feedsTable).where(whereClause).returning();
  if (!deleted) return c.json({ error: "Feed not found" }, 404);
  await c.env.DB.prepare("DELETE FROM post_tags WHERE tag = ?").bind(deleted.recordName).run().catch(() => {});
  await c.env.DB.prepare("DELETE FROM feed_stats_cache WHERE feed_id = ?").bind(id).run().catch(() => {});
  return new Response(null, { status: 204 });
});

route.get("/feeds/:id/keywords", async (c) => {
  const db = createDb(c.env.DB);
  const id = parseInt(c.req.param("id"), 10);
  if (isNaN(id)) return c.json({ error: "Invalid feed ID" }, 400);
  const keywords = await db
    .select()
    .from(keywordsTable)
    .where(eq(keywordsTable.feedId, id))
    .orderBy(keywordsTable.createdAt);
  return c.json(keywords);
});

route.post("/feeds/:id/keywords", async (c) => {
  const db = createDb(c.env.DB);
  const id = parseInt(c.req.param("id"), 10);
  if (isNaN(id)) return c.json({ error: "Invalid feed ID" }, 400);
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const rawKeyword = String(body.keyword ?? "").trim();
  if (!rawKeyword) return c.json({ error: "keyword is required" }, 400);

  const kind = ["include", "exclude", "hashtag", "author"].includes(String(body.kind ?? "include"))
    ? String(body.kind ?? "include")
    : "include";
  const normalized = kind === "author" ? rawKeyword : rawKeyword.toLowerCase().replace(/^#/, "");

  const [feed] = await db.select().from(feedsTable).where(eq(feedsTable.id, id));
  if (!feed) return c.json({ error: "Feed not found" }, 404);

  const [kw] = await db
    .insert(keywordsTable)
    .values({ feedId: id, keyword: normalized, kind })
    .returning();
  return c.json(kw, 201);
});

route.delete("/feeds/:id/keywords/:keywordId", async (c) => {
  const db = createDb(c.env.DB);
  const id = parseInt(c.req.param("id"), 10);
  const keywordId = parseInt(c.req.param("keywordId"), 10);
  if (isNaN(id) || isNaN(keywordId)) return c.json({ error: "Invalid ID" }, 400);
  const [deleted] = await db
    .delete(keywordsTable)
    .where(and(eq(keywordsTable.id, keywordId), eq(keywordsTable.feedId, id)))
    .returning();
  if (!deleted) return c.json({ error: "Keyword not found" }, 404);
  return new Response(null, { status: 204 });
});

route.get("/feeds/:id/posts", async (c) => {
  const db = createDb(c.env.DB);
  const id = parseInt(c.req.param("id"), 10);
  if (isNaN(id)) return c.json({ error: "Invalid feed ID" }, 400);
  const [feed] = await db.select().from(feedsTable).where(eq(feedsTable.id, id));
  if (!feed) return c.json({ error: "Feed not found" }, 404);

  const limit = Math.min(parseInt(c.req.query("limit") || "50", 10) || 50, 100);
  const cursor = c.req.query("cursor");
  const mode = c.req.query("mode") || "recent";
  const search = c.req.query("search")?.trim();

  let posts: Array<Record<string, unknown>> = [];
  let actualMode = mode;

  if (mode === "ranked") {
    const rankedSql = `
      SELECT p.id, p.uri, p.cid, p.author, p.text, p.algo_tags AS algoTags, p.indexed_at AS indexedAt,
             p.likes, p.reposts, p.replies, p.quotes, p.langs, p.has_media AS hasMedia,
             p.has_alt_text AS hasAltText, p.is_reply AS isReply, p.engagement_synced_at AS engagementSyncedAt,
             r.rank, r.final_score AS finalScore, r.quality_score AS qualityScore, r.computed_at AS computedAt
      FROM feed_ranked_posts r
      INNER JOIN indexed_posts p ON p.uri = r.post_uri
      WHERE r.feed_id = ? ${search ? "AND p.text LIKE ?" : ""}
      ORDER BY r.rank ASC
      LIMIT ?
    `;
    const rankedRes = await c.env.DB.prepare(rankedSql)
      .bind(...(search ? [feed.id, `%${search}%`, limit] : [feed.id, limit]))
      .all<Record<string, unknown>>();

    if ((rankedRes.results?.length ?? 0) > 0) {
      posts = rankedRes.results!;
    } else if (!search) {
      actualMode = "recent";
    }
  }

  if (actualMode !== "ranked") {
    const ts = cursor ? cursor.split("::")[0] : null;
    const binds: unknown[] = [feed.recordName];
    const extraWheres: string[] = [];
    if (ts) {
      extraWheres.push("pt.indexed_at < ?");
      binds.push(ts);
    }
    if (search) {
      extraWheres.push("p.text LIKE ?");
      binds.push(`%${search}%`);
    }
    const extraSql = extraWheres.length > 0 ? `AND ${extraWheres.join(" AND ")}` : "";
    const recentRes = await c.env.DB.prepare(
      `SELECT p.id, p.uri, p.cid, p.author, p.text, p.algo_tags AS algoTags, p.indexed_at AS indexedAt,
              p.likes, p.reposts, p.replies, p.quotes, p.langs, p.has_media AS hasMedia,
              p.has_alt_text AS hasAltText, p.is_reply AS isReply, p.engagement_synced_at AS engagementSyncedAt
       FROM post_tags pt
       JOIN indexed_posts p ON p.uri = pt.uri
       WHERE pt.tag = ? ${extraSql}
       ORDER BY pt.indexed_at DESC
       LIMIT ?`,
    )
      .bind(...binds, limit)
      .all<Record<string, unknown>>();

    await recordD1Meta(c.env, recentRes.meta, 1);
    posts = recentRes.results ?? [];
  }

  // Read cached total instead of scanning indexed_posts on every pagination click
  const statsList = await getFeedStatsCached(c.env);
  const total = statsList.find((s) => s.feedId === feed.id)?.postCount ?? posts.length;

  let nextCursor: string | undefined;
  if (actualMode !== "ranked" && posts.length >= limit) {
    const last = posts[posts.length - 1];
    nextCursor = `${String(last.indexedAt)}::${String(last.cid)}`;
  }

  return c.json({ posts, cursor: nextCursor, total, mode: actualMode });
});

/**
 * Import authors from a Bluesky List or Starter Pack URL/AT-URI directly into
 * a feed's curated `allowedAuthors` filterConfig.
 */
route.post("/feeds/:id/sync-list", async (c) => {
  const db = createDb(c.env.DB);
  const id = parseInt(c.req.param("id"), 10);
  if (isNaN(id)) return c.json({ error: "Invalid feed ID" }, 400);

  const [feed] = await db.select().from(feedsTable).where(eq(feedsTable.id, id));
  if (!feed) return c.json({ error: "Feed not found" }, 404);

  let body: { sourceUrl?: string; listUri?: string; mode?: "merge" | "replace" };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const rawSource = String(body.listUri ?? body.sourceUrl ?? "").trim();
  const syncMode = body.mode === "replace" ? "replace" : "merge";
  if (!rawSource) return c.json({ error: "listUri or sourceUrl is required" }, 400);

  try {
    const publicAgent = getPublicAgent();
    let listUri = rawSource;

    // Resolve bsky.app web URLs like https://bsky.app/starter-pack/handle/rkey or /profile/handle/lists/rkey
    const spMatch = rawSource.match(/bsky\.app\/starter-pack\/([^/]+)\/([^/?#]+)/);
    const listMatch = rawSource.match(/bsky\.app\/profile\/([^/]+)\/lists\/([^/?#]+)/);

    if (spMatch) {
      const actor = spMatch[1];
      const rkey = spMatch[2];
      const resolved = actor.startsWith("did:")
        ? actor
        : (await publicAgent.resolveHandle({ handle: actor })).data.did;
      const spRes = await publicAgent.app.bsky.graph.getStarterPack({
        starterPack: `at://${resolved}/app.bsky.graph.starterpack/${rkey}`,
      });
      listUri = spRes.data.starterPack.list?.uri ?? "";
    } else if (listMatch) {
      const actor = listMatch[1];
      const rkey = listMatch[2];
      const resolved = actor.startsWith("did:")
        ? actor
        : (await publicAgent.resolveHandle({ handle: actor })).data.did;
      listUri = `at://${resolved}/app.bsky.graph.list/${rkey}`;
    } else if (rawSource.includes("app.bsky.graph.starterpack")) {
      const spRes = await publicAgent.app.bsky.graph.getStarterPack({ starterPack: rawSource });
      listUri = spRes.data.starterPack.list?.uri ?? "";
    }

    if (!listUri.includes("app.bsky.graph.list")) {
      return c.json({ error: "Could not resolve a Bluesky List or Starter Pack URI" }, 400);
    }

    const memberDids: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 2; page++) {
      const res = await publicAgent.app.bsky.graph.getList({ list: listUri, limit: 100, cursor });
      for (const item of res.data.items) {
        memberDids.push(item.subject.did);
      }
      cursor = res.data.cursor;
      if (!cursor) break;
    }

    const currentConfig = parseFeedFilterConfig(feed.filterConfigJson);
    const mergedAuthors =
      syncMode === "replace"
        ? [...new Set(memberDids)]
        : [...new Set([...currentConfig.allowedAuthors, ...memberDids])];
    const updatedConfig: FeedFilterConfig = {
      ...currentConfig,
      allowedAuthors: mergedAuthors,
      sourceLists: [...new Set([...currentConfig.sourceLists, listUri])],
    };

    await db
      .update(feedsTable)
      .set({ filterConfigJson: JSON.stringify(updatedConfig), updatedAt: new Date().toISOString() })
      .where(eq(feedsTable.id, id));

    return c.json({
      ok: true,
      listUri,
      addedCount: memberDids.length,
      importedAuthors: memberDids.length,
      totalAllowedAuthors: updatedConfig.allowedAuthors.length,
    });
  } catch (err) {
    return c.json(
      { error: "Failed to sync Bluesky list", message: err instanceof Error ? err.message : String(err) },
      500,
    );
  }
});

// POST /feeds/:id/simulate — Dry-run ranking simulator (zero D1 writes)
route.post("/feeds/:id/simulate", async (c) => {
  const auth = getAuthContext(c);
  const id = parseInt(c.req.param("id"), 10);
  if (isNaN(id)) return c.json({ error: "Invalid feed ID" }, 400);

  const feed = await getFeedWithCount(
    c.env,
    id,
    auth.role === "owner" ? undefined : auth.tenantId,
  );
  if (!feed) return c.json({ error: "Feed not found" }, 404);

  let body: { rankingMode?: string; filterConfig?: Partial<FeedFilterConfig>; limit?: number } = {};
  try {
    body = await c.req.json();
  } catch {
    // Allow empty body to simulate saved settings
  }

  const simMode = normalizeRankingMode(body.rankingMode ?? feed.rankingMode);
  const simConfig = parseFeedFilterConfig(
    JSON.stringify({
      ...(feed.filterConfig ?? DEFAULT_FEED_FILTER_CONFIG),
      ...(body.filterConfig ?? {}),
    }),
  );
  const limit = Math.min(Math.max(Number(body.limit ?? 20), 1), 50);

  try {
    const cutoffIso = new Date(Date.now() - 72 * 3_600_000).toISOString();
    const res = await c.env.DB.prepare(
      `SELECT p.uri, p.author, p.text, p.indexed_at, p.likes, p.reposts, p.replies, p.quotes,
              COALESCE(p.has_media, 0) AS has_media, COALESCE(p.has_alt_text, 0) AS has_alt_text,
              COALESCE(p.hashtag_count, 0) AS hashtag_count, a.score AS author_score
       FROM post_tags pt
       JOIN indexed_posts p ON p.uri = pt.uri
       LEFT JOIN author_scores a ON a.did = p.author
       WHERE pt.tag = ? AND pt.indexed_at >= ?
       ORDER BY pt.indexed_at DESC
       LIMIT 60`,
    )
      .bind(feed.recordName, cutoffIso)
      .all<RankingCandidateRow>();

    await recordD1Meta(c.env, res.meta, 1);

    const interactionMap = new Map<string, number>();
    const simulated = scoreFeedCandidates(res.results ?? [], simMode, simConfig, interactionMap)
      .slice(0, limit)
      .map((item) => ({
        rank: item.rank,
        uri: item.post.uri,
        author: item.post.author,
        text: item.post.text,
        indexedAt: item.post.indexed_at,
        likes: item.post.likes,
        reposts: item.post.reposts,
        replies: item.post.replies,
        finalScore: Number(item.finalScore.toFixed(4)),
        qualityScore: Number(item.qualityScore.toFixed(4)),
        breakdown: item.breakdown,
      }));

    return c.json({
      ok: true,
      mode: simMode,
      candidateCount: res.results?.length ?? 0,
      posts: simulated,
    });
  } catch (err) {
    return c.json(
      { error: "Simulation failed", message: err instanceof Error ? err.message : String(err) },
      500,
    );
  }
});

// GET /feeds/:id/explain — Inspect currently persisted rank factors for top ranked posts
route.get("/feeds/:id/explain", async (c) => {
  const auth = getAuthContext(c);
  const id = parseInt(c.req.param("id"), 10);
  if (isNaN(id)) return c.json({ error: "Invalid feed ID" }, 400);

  const feed = await getFeedWithCount(
    c.env,
    id,
    auth.role === "owner" ? undefined : auth.tenantId,
  );
  if (!feed) return c.json({ error: "Feed not found" }, 404);

  try {
    const res = await c.env.DB.prepare(
      `SELECT r.rank, r.final_score, r.quality_score, r.score_breakdown_json, r.computed_at,
              p.uri, p.author, p.text, p.likes, p.reposts, p.replies, p.indexed_at
       FROM feed_ranked_posts r
       JOIN indexed_posts p ON p.uri = r.post_uri
       WHERE r.feed_id = ?
       ORDER BY r.rank ASC
       LIMIT 25`,
    )
      .bind(id)
      .all<{
        rank: number;
        final_score: number;
        quality_score: number;
        score_breakdown_json: string;
        computed_at: string;
        uri: string;
        author: string;
        text: string;
        likes: number;
        reposts: number;
        replies: number;
        indexed_at: string;
      }>();

    return c.json({
      feedId: id,
      rankingMode: feed.rankingMode,
      posts: (res.results ?? []).map((row) => {
        let breakdown: unknown = {};
        try {
          breakdown = JSON.parse(row.score_breakdown_json || "{}");
        } catch {
          breakdown = {};
        }
        return {
          rank: row.rank,
          uri: row.uri,
          author: row.author,
          text: row.text,
          likes: row.likes,
          reposts: row.reposts,
          replies: row.replies,
          indexedAt: row.indexed_at,
          finalScore: row.final_score,
          qualityScore: row.quality_score,
          computedAt: row.computed_at,
          breakdown,
        };
      }),
    });
  } catch (err) {
    return c.json(
      { error: "Failed to load rank breakdown", message: err instanceof Error ? err.message : String(err) },
      500,
    );
  }
});

route.post("/feeds/:id/publish", async (c) => {
  const auth = getAuthContext(c);
  if (!hasScope(auth, "feeds:write")) {
    return c.json({ error: "Forbidden", message: "feeds:write scope required" }, 403);
  }
  const db = createDb(c.env.DB);
  const id = parseInt(c.req.param("id"), 10);
  if (isNaN(id)) return c.json({ error: "Invalid feed ID" }, 400);

  const hostname = c.env.FEEDGEN_HOSTNAME;
  if (!hostname) {
    return c.json({ error: "Missing configuration", missing: ["FEEDGEN_HOSTNAME"] }, 400);
  }

  const [feed] = await db.select().from(feedsTable).where(eq(feedsTable.id, id));
  if (!feed || (auth.role !== "owner" && feed.tenantId !== auth.tenantId)) {
    return c.json({ error: "Feed not found" }, 404);
  }

  try {
    const agent = await getAgentForTenant(c.env, feed.tenantId || auth.tenantId);
    const publisherDid = agent.session?.did || c.env.FEEDGEN_PUBLISHER_DID;
    if (!publisherDid) {
      return c.json({ error: "Unable to resolve Bluesky publisher DID for this account" }, 400);
    }

    const record: Record<string, unknown> = {
      did: `did:web:${hostname}`,
      displayName: feed.displayName,
      description: feed.description ?? undefined,
      acceptsInteractions: true,
      createdAt: feed.publishedAt ?? new Date().toISOString(),
    };

    const feedAvatarUrl = feed.avatarUrl;
    if (feedAvatarUrl && (feedAvatarUrl.startsWith("data:") || feedAvatarUrl.startsWith("http"))) {
      try {
        let bytes: Uint8Array;
        let mimeType: string;

        if (feedAvatarUrl.startsWith("data:")) {
          const [header, b64] = feedAvatarUrl.split(",");
          mimeType = header.match(/data:([^;]+)/)?.[1] ?? "image/jpeg";
          const bin = atob(b64);
          bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        } else {
          const res = await fetch(feedAvatarUrl);
          mimeType = res.headers.get("content-type")?.split(";")[0]?.trim() ?? "image/jpeg";
          bytes = new Uint8Array(await res.arrayBuffer());
        }

        if (bytes.length > 0 && agent.session?.accessJwt) {
          const uploadRes = await fetch("https://bsky.social/xrpc/com.atproto.repo.uploadBlob", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${agent.session.accessJwt}`,
              "Content-Type": mimeType,
            },
            body: bytes,
          });
          if (uploadRes.ok) {
            const blobData = (await uploadRes.json()) as { blob: unknown };
            if (blobData.blob) record.avatar = blobData.blob;
          }
        }
      } catch (err) {
        console.warn("[publish] Avatar upload skipped:", err instanceof Error ? err.message : String(err));
      }
    }

    const result = await agent.api.com.atproto.repo.putRecord({
      repo: publisherDid,
      collection: "app.bsky.feed.generator",
      rkey: feed.recordName,
      record,
    });

    await db
      .update(feedsTable)
      .set({ publishedAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
      .where(eq(feedsTable.id, id));

    return c.json({
      uri: result.data.uri,
      cid: result.data.cid,
      feedUri: `at://${publisherDid}/app.bsky.feed.generator/${feed.recordName}`,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: "Failed to publish feed", message }, 500);
  }
});

route.get("/feeds/:id/auto-amplify", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  if (isNaN(id)) return c.json({ error: "Invalid ID" }, 400);
  const row = await c.env.DB.prepare("SELECT value FROM cron_settings WHERE key = ?")
    .bind(`auto_amplify_feed_${id}`)
    .first<{ value: string }>();
  if (!row) return c.json({ enabled: false, minScore: 0.3, maxPerDay: 3, delayMinutes: 60 });
  try {
    return c.json({ enabled: false, minScore: 0.3, maxPerDay: 3, delayMinutes: 60, ...JSON.parse(row.value) });
  } catch {
    return c.json({ enabled: false, minScore: 0.3, maxPerDay: 3, delayMinutes: 60 });
  }
});

route.post("/feeds/:id/auto-amplify", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  if (isNaN(id)) return c.json({ error: "Invalid ID" }, 400);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
  const key = `auto_amplify_feed_${id}`;
  const value = JSON.stringify(body);
  await c.env.DB.prepare(
    "INSERT INTO cron_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = datetime('now')",
  )
    .bind(key, value, value)
    .run();
  return c.json(body);
});

const BOOST_DEFAULTS = {
  enabled: false,
  dayOfWeek: 1,
  hourUtc: 9,
  template: null as string | null,
  lastBoostedAt: null as string | null,
};

route.get("/feeds/:id/boost", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  if (isNaN(id)) return c.json({ error: "Invalid ID" }, 400);
  const row = await c.env.DB.prepare("SELECT value FROM cron_settings WHERE key = ?")
    .bind(`feed_boost_${id}`)
    .first<{ value: string }>();
  if (!row) return c.json(BOOST_DEFAULTS);
  try {
    return c.json({ ...BOOST_DEFAULTS, ...JSON.parse(row.value) });
  } catch {
    return c.json(BOOST_DEFAULTS);
  }
});

route.post("/feeds/:id/boost", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  if (isNaN(id)) return c.json({ error: "Invalid ID" }, 400);
  let body: Partial<typeof BOOST_DEFAULTS>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
  const merged = { ...BOOST_DEFAULTS, ...body };
  const key = `feed_boost_${id}`;
  const value = JSON.stringify(merged);
  await c.env.DB.prepare(
    "INSERT INTO cron_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = datetime('now')",
  )
    .bind(key, value, value)
    .run();
  return c.json(merged);
});

export default route;
