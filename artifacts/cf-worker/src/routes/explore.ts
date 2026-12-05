import { Hono } from "hono";
import { getPublicAgent } from "../lib/bsky-session";
import type { HonoAppEnv } from "../middleware/auth";

const route = new Hono<HonoAppEnv>();

const STOPWORDS = new Set([
  "that", "this", "with", "from", "your", "have", "they", "will", "about", "what",
  "when", "where", "there", "which", "their", "would", "could", "should", "just", "more",
  "like", "into", "some", "over", "also", "than", "then", "been", "were", "here", "only",
  "them", "very", "make", "much", "good", "time", "people", "https", "bsky", "social",
]);

export interface BlueskyTrendingTopic {
  topic: string;
  description?: string;
  link?: string;
  category?: string;
  status?: string;
}

export interface BlueskyPopularFeed {
  uri: string;
  cid: string;
  displayName: string;
  description: string | null;
  avatar: string | null;
  likeCount: number;
  creatorHandle: string;
  creatorDid: string;
}

/**
 * Shared Bluesky public trend & popular feed fetcher used by both REST /api/bluesky/trends
 * and MCP `discover_bluesky_trends`.
 */
export async function fetchBlueskyTrendsAndPopularFeeds(limit = 18): Promise<{
  topics: BlueskyTrendingTopic[];
  popularFeeds: BlueskyPopularFeed[];
}> {
  const safeLimit = Math.min(Math.max(limit, 1), 30);
  const agent = getPublicAgent();

  let trendingTopics: BlueskyTrendingTopic[] = [];
  let popularFeeds: BlueskyPopularFeed[] = [];

  await Promise.all([
    agent.app.bsky.unspecced
      .getTrendingTopics({ limit: Math.min(safeLimit, 25) })
      .then((res) => {
        const topics = (res.data.topics ?? []) as Array<{
          topic?: string;
          displayName?: string;
          description?: string;
          link?: string;
        }>;
        trendingTopics = topics
          .map((t) => ({
            topic: String(t.topic ?? t.displayName ?? "").trim(),
            description: t.description ? String(t.description) : undefined,
            link: t.link ? String(t.link) : undefined,
          }))
          .filter((t) => Boolean(t.topic));
      })
      .catch(() => {
        trendingTopics = [];
      }),
    fetch(
      `https://public.api.bsky.app/xrpc/app.bsky.unspecced.getPopularFeedGenerators?limit=${safeLimit}`,
    )
      .then(async (res) => {
        if (!res.ok) return;
        const payload = (await res.json()) as {
          feeds?: Array<{
            uri: string;
            cid: string;
            displayName: string;
            description?: string;
            avatar?: string;
            likeCount?: number;
            creator?: { handle?: string; did?: string };
          }>;
        };
        popularFeeds = (payload.feeds ?? []).map((f) => ({
          uri: f.uri,
          cid: f.cid,
          displayName: f.displayName,
          description: f.description ?? null,
          avatar: f.avatar ?? null,
          likeCount: f.likeCount ?? 0,
          creatorHandle: f.creator?.handle ?? "",
          creatorDid: f.creator?.did ?? "",
        }));
      })
      .catch(() => {
        popularFeeds = [];
      }),
  ]);

  return { topics: trendingTopics, popularFeeds };
}

// GET /api/bluesky/trends — Live Bluesky popular feed generators + unspecced trending topics
route.get("/bluesky/trends", async (c) => {
  const limit = Math.min(parseInt(c.req.query("limit") || "18", 10) || 18, 30);
  const data = await fetchBlueskyTrendsAndPopularFeeds(limit);
  return c.json({
    ok: true,
    topics: data.topics,
    popularFeeds: data.popularFeeds,
  });
});

// GET /api/bluesky/inspect-feed?uri=at://... — Hydrate any Bluesky custom feed + extract cloneable keywords
route.get("/bluesky/inspect-feed", async (c) => {
  const uri = (c.req.query("uri") ?? "").trim();
  if (!uri.startsWith("at://")) {
    return c.json({ error: "Valid at:// feed generator URI required" }, 400);
  }

  try {
    const agent = getPublicAgent();
    const [metaRes, itemsRes] = await Promise.all([
      agent.app.bsky.feed.getFeedGenerator({ feed: uri }),
      agent.app.bsky.feed.getFeed({ feed: uri, limit: 25 }),
    ]);

    const wordCounts = new Map<string, number>();
    const posts = itemsRes.data.feed.map((item) => {
      const p = item.post;
      const text = String((p.record as { text?: string } | undefined)?.text ?? "");
      for (const word of text.toLowerCase().replace(/[^a-z0-9#\s]/g, " ").split(/\s+/)) {
        const clean = word.replace(/^#/, "");
        if (clean.length < 4 || STOPWORDS.has(clean)) continue;
        wordCounts.set(clean, (wordCounts.get(clean) ?? 0) + 1);
      }
      return {
        uri: p.uri,
        cid: p.cid,
        authorHandle: p.author.handle,
        authorDid: p.author.did,
        authorName: p.author.displayName ?? null,
        text,
        likeCount: p.likeCount ?? 0,
        repostCount: p.repostCount ?? 0,
        replyCount: p.replyCount ?? 0,
        indexedAt: p.indexedAt,
      };
    });

    const suggestedKeywords = [...wordCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([word, count]) => ({ word, count }));

    return c.json({
      ok: true,
      generator: {
        uri: metaRes.data.view.uri,
        displayName: metaRes.data.view.displayName,
        description: metaRes.data.view.description ?? null,
        likeCount: metaRes.data.view.likeCount ?? 0,
        creatorHandle: metaRes.data.view.creator.handle,
      },
      suggestedKeywords,
      posts,
    });
  } catch (err) {
    return c.json(
      { error: "Failed to inspect feed", message: err instanceof Error ? err.message : String(err) },
      500,
    );
  }
});

export default route;
