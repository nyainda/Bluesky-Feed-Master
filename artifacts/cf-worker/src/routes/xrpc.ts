import { Hono } from "hono";
import { eq, asc, gt, and } from "drizzle-orm";
import { createDb, feedsTable, feedRankedPostsTable } from "../db";
import { recordD1Meta } from "../lib/d1-metrics";
import { normalizeRankingMode, parseFeedFilterConfig } from "../lib/feed-rules";
import type { Env } from "../index";

const route = new Hono<{ Bindings: Env }>();

route.get("/.well-known/did.json", (c) => {
  const hostname = c.env.FEEDGEN_HOSTNAME || new URL(c.req.url).hostname;
  const serviceDid = `did:web:${hostname}`;
  return c.json({
    "@context": ["https://www.w3.org/ns/did/v1"],
    id: serviceDid,
    service: [
      {
        id: "#bsky_fg",
        type: "BskyFeedGenerator",
        serviceEndpoint: `https://${hostname}`,
      },
    ],
  });
});

route.get("/xrpc/app.bsky.feed.describeFeedGenerator", async (c) => {
  const db = createDb(c.env.DB);
  const hostname = c.env.FEEDGEN_HOSTNAME || new URL(c.req.url).hostname;
  const publisherDid = c.env.FEEDGEN_PUBLISHER_DID || "";
  const serviceDid = `did:web:${hostname}`;

  const feeds = await db.select().from(feedsTable).where(eq(feedsTable.isActive, true));

  c.header("Cache-Control", "public, max-age=60, s-maxage=300");
  return c.json({
    did: serviceDid,
    acceptsInteractions: true,
    feeds: feeds.map((f) => ({
      uri: `at://${publisherDid}/app.bsky.feed.generator/${f.recordName}`,
    })),
  });
});

route.get("/xrpc/app.bsky.feed.getFeedSkeleton", async (c) => {
  const db = createDb(c.env.DB);
  const feedUri = c.req.query("feed");
  const limit = Math.min(Math.max(1, parseInt(c.req.query("limit") || "30", 10) || 30), 100);
  const cursor = c.req.query("cursor");

  const cf = (c.req.raw as { cf?: Record<string, unknown> }).cf ?? {};
  const country = (cf["country"] as string | undefined) ?? "XX";
  const continent = (cf["continent"] as string | undefined) ?? "unknown";
  const colo = (cf["colo"] as string | undefined) ?? "unknown";
  const region = (cf["region"] as string | undefined) ?? "";

  if (!feedUri) {
    return c.json({ error: "MissingFeed", message: "feed parameter required" }, 400);
  }

  const parts = feedUri.split("/");
  const algoName = parts[parts.length - 1];

  const [feed] = await db.select().from(feedsTable).where(eq(feedsTable.recordName, algoName));
  if (!feed) {
    return c.json({ error: "UnsupportedAlgorithm", message: `Unknown feed: ${algoName}` }, 404);
  }

  try {
    const isRankedCursor = cursor?.startsWith("r::");
    const rankOffset = isRankedCursor ? parseInt(cursor!.slice(3), 10) || 0 : 0;
    const reqId = crypto.randomUUID().slice(0, 12);

    type SkeletonItem = { post: string; feedContext?: string };
    let skeleton: SkeletonItem[] = [];
    let nextCursor: string | undefined;

    if (!cursor) {
      const mode = normalizeRankingMode(feed.rankingMode);
      const filterConfig = parseFeedFilterConfig(feed.filterConfigJson);
      const pinnedItems: SkeletonItem[] = (filterConfig.pinnedPostUris ?? [])
        .slice(0, 3)
        .map((uri) => ({ post: uri, feedContext: `${feed.recordName}:pinned` }));
      const pinnedSet = new Set(pinnedItems.map((p) => p.post));

      // First page: pinned posts + hybrid recent-first (from post_tags index) + precomputed ranked posts
      const RECENT_SLOTS = mode === "chronological" ? limit : Math.min(8, limit);

      const recentRes = await c.env.DB.prepare(
        `SELECT uri FROM post_tags WHERE tag = ? ORDER BY indexed_at DESC LIMIT ?`,
      )
        .bind(feed.recordName, RECENT_SLOTS)
        .all<{ uri: string }>();
      await recordD1Meta(c.env, recentRes.meta, 1);

      const recentRows = (recentRes.results ?? [])
        .filter((r) => !pinnedSet.has(r.uri))
        .map((r) => ({ post: r.uri, feedContext: `${feed.recordName}:recent` }));
      const usedSet = new Set([...pinnedSet, ...recentRows.map((r) => r.post)]);
      const remainingSlots = Math.max(0, limit - pinnedItems.length - recentRows.length);
      let rankedFiller: SkeletonItem[] = [];

      if (remainingSlots > 0) {
        const ranked = await db
          .select({ postUri: feedRankedPostsTable.postUri })
          .from(feedRankedPostsTable)
          .where(eq(feedRankedPostsTable.feedId, feed.id))
          .orderBy(asc(feedRankedPostsTable.rank))
          .limit(remainingSlots + RECENT_SLOTS);

        rankedFiller = ranked
          .filter((r) => !usedSet.has(r.postUri))
          .slice(0, remainingSlots)
          .map((r) => ({
            post: r.postUri,
            feedContext: `${feed.recordName}:${mode}`,
          }));
      }

      skeleton = [...pinnedItems, ...recentRows, ...rankedFiller].slice(0, limit);

      if (rankedFiller.length >= remainingSlots && remainingSlots > 0) {
        nextCursor = `r::${rankedFiller.length + RECENT_SLOTS}`;
      } else if (recentRows.length >= RECENT_SLOTS && remainingSlots === 0) {
        const lastUri = recentRows[recentRows.length - 1]?.post;
        if (lastUri) {
          const tsRow = await c.env.DB.prepare(
            "SELECT indexed_at FROM post_tags WHERE uri = ? AND tag = ? LIMIT 1",
          )
            .bind(lastUri, feed.recordName)
            .first<{ indexed_at: string }>();
          if (tsRow?.indexed_at) nextCursor = `${tsRow.indexed_at}::0`;
        }
      }
    } else if (isRankedCursor || rankOffset > 0) {
      const ranked = await db
        .select({ postUri: feedRankedPostsTable.postUri })
        .from(feedRankedPostsTable)
        .where(
          and(
            eq(feedRankedPostsTable.feedId, feed.id),
            gt(feedRankedPostsTable.rank, rankOffset),
          ),
        )
        .orderBy(asc(feedRankedPostsTable.rank))
        .limit(limit);

      skeleton = ranked.map((r) => ({
        post: r.postUri,
        feedContext: `${feed.recordName}:ranked`,
      }));
      if (ranked.length >= limit) {
        nextCursor = `r::${rankOffset + limit}`;
      }
    } else {
      const [ts] = cursor.split("::");
      const rowsRes = await c.env.DB.prepare(
        `SELECT uri, indexed_at FROM post_tags
         WHERE tag = ? ${ts ? "AND indexed_at < ?" : ""}
         ORDER BY indexed_at DESC
         LIMIT ?`,
      )
        .bind(...(ts ? [feed.recordName, ts, limit] : [feed.recordName, limit]))
        .all<{ uri: string; indexed_at: string }>();

      await recordD1Meta(c.env, rowsRes.meta, 1);
      const rows = rowsRes.results ?? [];
      skeleton = rows.map((r) => ({
        post: r.uri,
        feedContext: `${feed.recordName}:recent`,
      }));
      if (rows.length >= limit) {
        const last = rows[rows.length - 1];
        nextCursor = `${last.indexed_at}::0`;
      }
    }

    c.header("Cache-Control", "public, max-age=15, s-maxage=30, stale-while-revalidate=60");
    c.header("CDN-Cache-Control", "max-age=30");
    c.header("Vary", "Accept");
    c.header("X-Served-Country", country);
    c.header("X-Served-Continent", continent);
    c.header("X-Served-Colo", colo);
    if (region) c.header("X-Served-Region", region);

    return c.json({ feed: skeleton, cursor: nextCursor, reqId });
  } catch (err) {
    console.error(`Error serving feed ${algoName}:`, err);
    return c.json({ error: "InternalServerError" }, 500);
  }
});

/**
 * ATProto Feed Feedback Loop (`app.bsky.feed.sendInteractions`).
 * Captures interactionSeen, interactionLike, interactionRepost, requestMore,
 * and requestLess events so `precomputeFeedRankings` adapts to real user signals.
 */
route.post("/xrpc/app.bsky.feed.sendInteractions", async (c) => {
  let body: {
    interactions?: Array<{
      item?: string;
      event?: string;
      feedContext?: string;
      reqId?: string;
    }>;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "InvalidRequest", message: "Invalid JSON body" }, 400);
  }

  const interactions = Array.isArray(body.interactions) ? body.interactions.slice(0, 50) : [];
  if (interactions.length === 0) return c.json({});

  const stmts: D1PreparedStatement[] = [];
  for (const item of interactions) {
    if (!item.item || !item.event) continue;
    const feedSlug = item.feedContext?.split(":")[0] ?? "unknown";
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO feed_interactions (feed_uri, item_uri, event, feed_context, req_id)
         VALUES (?, ?, ?, ?, ?)`,
      ).bind(
        feedSlug,
        String(item.item),
        String(item.event),
        item.feedContext ? String(item.feedContext) : null,
        item.reqId ? String(item.reqId) : null,
      ),
    );
  }

  if (stmts.length > 0) {
    await c.env.DB.batch(stmts).catch(() => {});
  }

  return c.json({});
});

route.get("/api/geo", (c) => {
  const cf = (c.req.raw as { cf?: Record<string, unknown> }).cf ?? {};
  return c.json({
    country: (cf["country"] as string | undefined) ?? "XX",
    continent: (cf["continent"] as string | undefined) ?? "unknown",
    colo: (cf["colo"] as string | undefined) ?? "unknown",
    city: (cf["city"] as string | undefined) ?? null,
    region: (cf["region"] as string | undefined) ?? null,
    latitude: (cf["latitude"] as string | undefined) ?? null,
    longitude: (cf["longitude"] as string | undefined) ?? null,
    timezone: (cf["timezone"] as string | undefined) ?? null,
  });
});

export default route;
