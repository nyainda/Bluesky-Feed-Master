import { Hono } from "hono";
import type { Env } from "../index";
import { getAuthenticatedAgent, getPublicAgent } from "../lib/bsky-session";
import { getD1BudgetHistory, getFeedStatsCached, refreshFeedStatsCache } from "../lib/d1-metrics";
import { runIndexer } from "../lib/indexer";
import { precomputeFeedRankings } from "../lib/feed-ranking";
import { DEFAULT_FEED_FILTER_CONFIG, parseFeedFilterConfig, type RankingMode } from "../lib/feed-rules";
import { syndicatePost } from "../lib/syndication";

const route = new Hono<{ Bindings: Env }>();

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: "list_feeds",
    description:
      "List all custom Bluesky feeds with cached post counts, 1h/24h velocity, ranking mode, and filter config.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "create_feed",
    description: "Create a new custom Bluesky algorithmic feed and optional initial include keywords.",
    inputSchema: {
      type: "object",
      properties: {
        recordName: { type: "string", description: "URL-safe slug e.g. ai-builders (max 30 chars)" },
        displayName: { type: "string", description: "Human-readable feed title" },
        description: { type: "string", description: "Optional feed description" },
        rankingMode: { type: "string", enum: ["balanced", "chronological", "velocity", "curated"] },
        keywords: { type: "array", items: { type: "string" }, description: "Initial include keywords" },
      },
      required: ["recordName", "displayName"],
    },
  },
  {
    name: "update_feed_rules",
    description:
      "Update a feed's rankingMode and filter rules (excludeKeywords, langs, mediaOnly, excludeReplies, minChars, minLikes, minAuthorScore, allowedAuthors, blockedAuthors).",
    inputSchema: {
      type: "object",
      properties: {
        feedId: { type: "integer", description: "Feed ID" },
        rankingMode: { type: "string", enum: ["balanced", "chronological", "velocity", "curated"] },
        filterConfig: { type: "object" },
        includeKeywords: { type: "array", items: { type: "string" } },
      },
      required: ["feedId"],
    },
  },
  {
    name: "query_feed_posts",
    description: "Query ranked skeleton or recent indexed posts for a feed without full-table scans.",
    inputSchema: {
      type: "object",
      properties: {
        feedId: { type: "integer" },
        mode: { type: "string", enum: ["ranked", "recent"], default: "ranked" },
        search: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
      required: ["feedId"],
    },
  },
  {
    name: "trigger_feed_refresh",
    description: "Run an immediate search index pass and recompute pre-ranked feed skeletons.",
    inputSchema: {
      type: "object",
      properties: {
        maxFeeds: { type: "integer", minimum: 1, maximum: 10, default: 3 },
      },
    },
  },
  {
    name: "get_d1_budget",
    description:
      "Inspect Cloudflare D1 free-tier budget telemetry (5M rows_read/day, 100K rows_written/day), cron tick health, and Jetstream cursor lag.",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 1, maximum: 30, default: 7 },
      },
    },
  },
  {
    name: "get_feed_analytics",
    description:
      "Get top authors, interaction telemetry (sendInteractions show/like/repost/less), and keyword suggestions for a feed.",
    inputSchema: {
      type: "object",
      properties: {
        feedId: { type: "integer" },
      },
      required: ["feedId"],
    },
  },
  {
    name: "compose_bluesky_post",
    description: "Publish a single post or thread directly to Bluesky (with facets & auto-syndication).",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Primary post text" },
        threadParts: { type: "array", items: { type: "string" } },
        langs: { type: "array", items: { type: "string" } },
      },
      required: ["text"],
    },
  },
  {
    name: "schedule_bluesky_post",
    description: "Schedule a post or thread in D1 scheduled_posts for automated publishing at scheduledAt (ISO timestamp).",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        threadParts: { type: "array", items: { type: "string" } },
        scheduledAt: { type: "string", description: "ISO 8601 UTC timestamp" },
      },
      required: ["text", "scheduledAt"],
    },
  },
  {
    name: "inspect_starter_pack_or_list",
    description:
      "Resolve a Bluesky Starter Pack or List AT URI into member DIDs/handles, and optionally import members into a feed's allowlist.",
    inputSchema: {
      type: "object",
      properties: {
        uri: { type: "string", description: "at:// URI of a Bluesky starter pack or list" },
        importToFeedId: { type: "integer", description: "Optional feed ID to sync members into allowedAuthors" },
      },
      required: ["uri"],
    },
  },
  {
    name: "get_audience_pulse",
    description: "Get live Bluesky account profile counts, latest follower snapshot deltas, and follow/unfollow queue stats.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

async function executeMcpTool(
  env: Env,
  name: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  switch (name) {
    case "list_feeds": {
      const [feedsRes, stats] = await Promise.all([
        env.DB.prepare(
          `SELECT id, record_name, display_name, description, is_active, ranking_mode, filter_config_json, published_at, updated_at
           FROM feeds ORDER BY id ASC`,
        ).all<{
          id: number;
          record_name: string;
          display_name: string;
          description: string | null;
          is_active: number;
          ranking_mode: string;
          filter_config_json: string;
          published_at: string | null;
          updated_at: string;
        }>(),
        getFeedStatsCached(env),
      ]);
      const byId = new Map(stats.map((s) => [s.feedId, s]));
      return (feedsRes.results ?? []).map((f) => {
        const s = byId.get(f.id);
        return {
          id: f.id,
          recordName: f.record_name,
          displayName: f.display_name,
          description: f.description,
          isActive: Boolean(f.is_active),
          rankingMode: (f.ranking_mode || "balanced") as RankingMode,
          filterConfig: parseFeedFilterConfig(f.filter_config_json),
          publishedAt: f.published_at,
          postCount: s?.postCount ?? 0,
          postsLast1h: s?.postsLast1h ?? 0,
          postsLast24h: s?.postsLast24h ?? 0,
          lastIndexedAt: s?.lastIndexedAt ?? null,
        };
      });
    }

    case "create_feed": {
      const recordName = String(args.recordName ?? "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "");
      const displayName = String(args.displayName ?? "").trim();
      const description = args.description ? String(args.description).trim() : null;
      const rankingMode = String(args.rankingMode ?? "balanced") as RankingMode;
      if (!recordName || !displayName) throw new Error("recordName and displayName are required");

      const inserted = await env.DB.prepare(
        `INSERT INTO feeds (record_name, display_name, description, ranking_mode, filter_config_json)
         VALUES (?, ?, ?, ?, ?)
         RETURNING id, record_name, display_name, ranking_mode`,
      )
        .bind(recordName, displayName, description, rankingMode, JSON.stringify(DEFAULT_FEED_FILTER_CONFIG))
        .first<{ id: number; record_name: string; display_name: string; ranking_mode: string }>();

      const kws = Array.isArray(args.keywords) ? args.keywords.map((k) => String(k).trim()).filter(Boolean) : [];
      if (inserted && kws.length > 0) {
        const stmts = kws.map((kw) =>
          env.DB.prepare("INSERT INTO keywords (feed_id, keyword, kind) VALUES (?, ?, 'include')").bind(
            inserted.id,
            kw,
          ),
        );
        await env.DB.batch(stmts);
      }
      await refreshFeedStatsCache(env);
      return { ok: true, feed: inserted, addedKeywords: kws };
    }

    case "update_feed_rules": {
      const feedId = Number(args.feedId);
      if (!Number.isFinite(feedId) || feedId <= 0) throw new Error("Valid feedId is required");
      const current = await env.DB.prepare(
        "SELECT ranking_mode, filter_config_json FROM feeds WHERE id = ?",
      )
        .bind(feedId)
        .first<{ ranking_mode: string; filter_config_json: string }>();
      if (!current) throw new Error(`Feed ${feedId} not found`);

      const nextMode = args.rankingMode ? String(args.rankingMode) : current.ranking_mode;
      const mergedConfig = parseFeedFilterConfig(
        JSON.stringify({
          ...parseFeedFilterConfig(current.filter_config_json),
          ...(typeof args.filterConfig === "object" && args.filterConfig ? args.filterConfig : {}),
        }),
      );

      await env.DB.prepare(
        `UPDATE feeds SET ranking_mode = ?, filter_config_json = ?, updated_at = datetime('now') WHERE id = ?`,
      )
        .bind(nextMode, JSON.stringify(mergedConfig), feedId)
        .run();

      if (Array.isArray(args.includeKeywords)) {
        const kws = [...new Set(args.includeKeywords.map((k) => String(k).trim()).filter(Boolean))];
        await env.DB.prepare("DELETE FROM keywords WHERE feed_id = ? AND kind = 'include'")
          .bind(feedId)
          .run();
        if (kws.length > 0) {
          await env.DB.batch(
            kws.map((kw) =>
              env.DB.prepare("INSERT INTO keywords (feed_id, keyword, kind) VALUES (?, ?, 'include')").bind(
                feedId,
                kw,
              ),
            ),
          );
        }
      }
      return { ok: true, feedId, rankingMode: nextMode, filterConfig: mergedConfig };
    }

    case "query_feed_posts": {
      const feedId = Number(args.feedId);
      const mode = args.mode === "recent" ? "recent" : "ranked";
      const limit = Math.min(Math.max(Number(args.limit ?? 20), 1), 50);
      const search = typeof args.search === "string" ? args.search.trim() : "";

      const feed = await env.DB.prepare("SELECT id, record_name, display_name FROM feeds WHERE id = ?")
        .bind(feedId)
        .first<{ id: number; record_name: string; display_name: string }>();
      if (!feed) throw new Error(`Feed ${feedId} not found`);

      if (mode === "ranked") {
        const rows = await env.DB.prepare(
          `SELECT r.rank, r.final_score, r.quality_score, p.uri, p.author, p.text, p.likes, p.reposts, p.replies, p.indexed_at
           FROM feed_ranked_posts r
           INNER JOIN indexed_posts p ON p.uri = r.post_uri
           WHERE r.feed_id = ?
           ${search ? "AND p.text LIKE ?" : ""}
           ORDER BY r.rank ASC
           LIMIT ?`,
        )
          .bind(...(search ? [feedId, `%${search}%`, limit] : [feedId, limit]))
          .all();
        if ((rows.results?.length ?? 0) > 0) {
          return { feed, mode: "ranked", posts: rows.results };
        }
      }

      const recent = await env.DB.prepare(
        `SELECT p.uri, p.author, p.text, p.likes, p.reposts, p.replies, p.indexed_at
         FROM post_tags pt
         INNER JOIN indexed_posts p ON p.uri = pt.uri
         WHERE pt.tag = ?
         ${search ? "AND p.text LIKE ?" : ""}
         ORDER BY pt.indexed_at DESC
         LIMIT ?`,
      )
        .bind(...(search ? [feed.record_name, `%${search}%`, limit] : [feed.record_name, limit]))
        .all();
      return { feed, mode: "recent", posts: recent.results ?? [] };
    }

    case "trigger_feed_refresh": {
      const maxFeeds = Math.min(Math.max(Number(args.maxFeeds ?? 3), 1), 10);
      const indexResults = await runIndexer(env, { maxFeeds });
      await precomputeFeedRankings(env, { force: true });
      await refreshFeedStatsCache(env);
      return { ok: true, indexResults };
    }

    case "get_d1_budget": {
      const days = Math.min(Math.max(Number(args.days ?? 7), 1), 30);
      const [budget, kvRows] = await Promise.all([
        getD1BudgetHistory(env, days),
        env.DB.prepare(
          `SELECT key, value FROM cron_settings WHERE key IN ('last_cron_tick','jetstream_last_run','jetstream_last_indexed','jetstream_last_events')`,
        ).all<{ key: string; value: string }>(),
      ]);
      const kv: Record<string, string> = {};
      for (const r of kvRows.results ?? []) kv[r.key] = r.value;
      return { budget, cron: kv };
    }

    case "get_feed_analytics": {
      const feedId = Number(args.feedId);
      const feed = await env.DB.prepare("SELECT id, record_name, display_name FROM feeds WHERE id = ?")
        .bind(feedId)
        .first<{ id: number; record_name: string; display_name: string }>();
      if (!feed) throw new Error(`Feed ${feedId} not found`);
      const feedUri = env.FEEDGEN_PUBLISHER_DID
        ? `at://${env.FEEDGEN_PUBLISHER_DID}/app.bsky.feed.generator/${feed.record_name}`
        : "";
      const [authorsRes, interactionsRes] = await Promise.all([
        env.DB.prepare(
          `SELECT p.author, COUNT(*) AS post_count, SUM(p.likes) AS total_likes, SUM(p.reposts) AS total_reposts
           FROM post_tags pt
           INNER JOIN indexed_posts p ON p.uri = pt.uri
           WHERE pt.tag = ?
           GROUP BY p.author
           ORDER BY total_likes DESC, post_count DESC
           LIMIT 10`,
        )
          .bind(feed.record_name)
          .all(),
        feedUri
          ? env.DB.prepare(
              `SELECT event, COUNT(*) AS cnt FROM feed_interactions WHERE feed_uri = ? GROUP BY event`,
            )
              .bind(feedUri)
              .all()
          : Promise.resolve({ results: [] }),
      ]);
      return {
        feed,
        topAuthors: authorsRes.results ?? [],
        interactions: interactionsRes.results ?? [],
      };
    }

    case "compose_bluesky_post": {
      const text = String(args.text ?? "").trim();
      if (!text) throw new Error("text is required");
      const threadParts = Array.isArray(args.threadParts)
        ? args.threadParts.map((t) => String(t).trim()).filter(Boolean)
        : [];
      const langs = Array.isArray(args.langs) ? args.langs.map(String).slice(0, 3) : undefined;

      const { RichText } = await import("@atproto/api");
      const agent = await getAuthenticatedAgent(env);
      const allTexts = [text, ...threadParts];
      let replyRef: { root: { uri: string; cid: string }; parent: { uri: string; cid: string } } | undefined;
      let rootRef: { uri: string; cid: string } | undefined;
      const uris: string[] = [];

      for (const itemText of allTexts) {
        const rt = new RichText({ text: itemText });
        await rt.detectFacets(agent);
        const res = await agent.post({ text: rt.text, facets: rt.facets, reply: replyRef, langs });
        uris.push(res.uri);
        if (!rootRef) rootRef = { uri: res.uri, cid: res.cid };
        replyRef = { root: rootRef, parent: { uri: res.uri, cid: res.cid } };
      }

      if (rootRef?.uri) {
        await syndicatePost(env, rootRef.uri, text).catch(() => {});
      }
      return { ok: true, uri: rootRef?.uri ?? null, uris };
    }

    case "schedule_bluesky_post": {
      const text = String(args.text ?? "").trim();
      const scheduledAt = String(args.scheduledAt ?? "").trim();
      if (!text || !scheduledAt) throw new Error("text and scheduledAt are required");
      const threadParts = Array.isArray(args.threadParts)
        ? args.threadParts.map((t) => String(t).trim()).filter(Boolean)
        : [];
      const inserted = await env.DB.prepare(
        `INSERT INTO scheduled_posts (text, thread_parts, is_thread, scheduled_at, status)
         VALUES (?, ?, ?, ?, 'pending')
         RETURNING id, status, scheduled_at`,
      )
        .bind(
          text,
          threadParts.length > 0 ? JSON.stringify(threadParts) : null,
          threadParts.length > 0 ? 1 : 0,
          scheduledAt,
        )
        .first();
      return { ok: true, scheduledPost: inserted };
    }

    case "inspect_starter_pack_or_list": {
      const uri = String(args.uri ?? "").trim();
      if (!uri.startsWith("at://")) throw new Error("Valid at:// URI is required");
      const agent = getPublicAgent();
      let listUri = uri;
      let title = "Bluesky List";
      if (uri.includes("/app.bsky.graph.starterpack/")) {
        const sp = await agent.app.bsky.graph.getStarterPack({ starterPack: uri });
        const rec = sp.data.starterPack.record as { name?: string } | undefined;
        title = rec?.name ?? title;
        if (sp.data.starterPack.list?.uri) listUri = sp.data.starterPack.list.uri;
      }
      const listRes = await agent.app.bsky.graph.getList({ list: listUri, limit: 100 });
      const dids = listRes.data.items.map((i) => i.subject.did);
      const members = listRes.data.items.map((i) => ({
        did: i.subject.did,
        handle: i.subject.handle,
        displayName: i.subject.displayName ?? null,
      }));

      const targetFeedId = Number(args.importToFeedId);
      let syncedFeedId: number | null = null;
      if (Number.isFinite(targetFeedId) && targetFeedId > 0) {
        const f = await env.DB.prepare("SELECT filter_config_json FROM feeds WHERE id = ?")
          .bind(targetFeedId)
          .first<{ filter_config_json: string }>();
        if (f) {
          const cfg = parseFeedFilterConfig(f.filter_config_json);
          cfg.allowedAuthors = [...new Set([...cfg.allowedAuthors, ...dids])];
          cfg.sourceLists = [...new Set([...cfg.sourceLists, listUri])];
          await env.DB.prepare(
            "UPDATE feeds SET filter_config_json = ?, updated_at = datetime('now') WHERE id = ?",
          )
            .bind(JSON.stringify(cfg), targetFeedId)
            .run();
          syncedFeedId = targetFeedId;
        }
      }
      return { uri, listUri, title, memberCount: members.length, members, syncedFeedId };
    }

    case "get_audience_pulse": {
      const [snapRes, followQRes, unfollowQRes] = await Promise.all([
        env.DB.prepare(
          "SELECT followers_count, follows_count, posts_count, recorded_at FROM follower_snapshots ORDER BY id DESC LIMIT 2",
        ).all(),
        env.DB.prepare("SELECT status, COUNT(*) AS n FROM auto_follow_queue GROUP BY status")
          .all()
          .catch(() => ({ results: [] })),
        env.DB.prepare("SELECT status, COUNT(*) AS n FROM unfollow_scheduled_queue GROUP BY status")
          .all()
          .catch(() => ({ results: [] })),
      ]);
      return {
        handle: env.BLUESKY_HANDLE || null,
        snapshots: snapRes.results ?? [],
        followQueue: followQRes.results ?? [],
        unfollowQueue: unfollowQRes.results ?? [],
      };
    }

    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

export async function handleJsonRpcMessage(env: Env, msg: JsonRpcRequest) {
  const { id, method, params = {} } = msg;

  // Notifications without an id require no JSON-RPC response object
  if (method === "notifications/initialized" && (id === undefined || id === null)) {
    return null;
  }

  try {
    let result: unknown;
    switch (method) {
      case "initialize":
        result = {
          protocolVersion: "2025-03-26",
          serverInfo: { name: "feedforge-mcp", version: "2.0.0" },
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false },
          },
        };
        break;
      case "ping":
      case "notifications/initialized":
        result = {};
        break;
      case "tools/list":
        result = { tools: MCP_TOOLS };
        break;
      case "tools/call": {
        const toolName = String(params.name ?? "");
        const toolArgs = (params.arguments as Record<string, unknown> | undefined) ?? {};
        try {
          const data = await executeMcpTool(env, toolName, toolArgs);
          result = {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
            isError: false,
          };
        } catch (toolErr) {
          result = {
            content: [
              {
                type: "text",
                text: `Error executing ${toolName}: ${toolErr instanceof Error ? toolErr.message : String(toolErr)}`,
              },
            ],
            isError: true,
          };
        }
        break;
      }
      case "resources/list":
        result = {
          resources: [
            {
              uri: "feedforge://system/overview",
              name: "FeedForge System Overview",
              mimeType: "application/json",
              description: "Current feeds, stats cache, and active rules",
            },
            {
              uri: "feedforge://d1/budget",
              name: "Cloudflare D1 Budget Telemetry",
              mimeType: "application/json",
              description: "Daily D1 rows read/written vs free-tier caps",
            },
          ],
        };
        break;
      case "resources/read": {
        const uri = String(params.uri ?? "");
        if (uri === "feedforge://d1/budget") {
          const budget = await getD1BudgetHistory(env, 14);
          result = {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(budget, null, 2) }],
          };
        } else {
          const feeds = await executeMcpTool(env, "list_feeds", {});
          result = {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify({ feeds }, null, 2) }],
          };
        }
        break;
      }
      default:
        return {
          jsonrpc: "2.0",
          id: id ?? null,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
    }

    return { jsonrpc: "2.0", id: id ?? null, result };
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

route.get("/mcp", (c) =>
  c.json({
    name: "feedforge-mcp",
    version: "2.0.0",
    transport: "streamable-http",
    endpoint: "/mcp",
    tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
  }),
);

route.post("/mcp", async (c) => {
  let payload: unknown;
  try {
    payload = await c.req.json();
  } catch {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  const sessionId = c.req.header("Mcp-Session-Id") || crypto.randomUUID();
  c.header("Mcp-Session-Id", sessionId);

  if (Array.isArray(payload)) {
    const responses = (
      await Promise.all(payload.map((item) => handleJsonRpcMessage(c.env, item as JsonRpcRequest)))
    ).filter(Boolean);
    if (responses.length === 0) return c.body(null, 202);
    return c.json(responses);
  }

  const response = await handleJsonRpcMessage(c.env, payload as JsonRpcRequest);
  if (!response) return c.body(null, 202);
  return c.json(response);
});

route.get("/api/mcp/info", (c) => {
  const origin = new URL(c.req.url).origin;
  const endpoint = `${origin}/mcp`;
  const requiresApiKey = Boolean(c.env.ADMIN_API_KEY?.trim());
  return c.json({
    name: "feedforge-mcp",
    version: "2.0.0",
    protocolVersion: "2025-03-26",
    transport: "streamable-http",
    endpoint,
    requiresApiKey,
    tools: MCP_TOOLS,
    clientConfigExample: {
      mcpServers: {
        feedforge: {
          url: endpoint,
          headers: requiresApiKey ? { Authorization: "Bearer <YOUR_ADMIN_API_KEY>" } : {},
        },
      },
    },
  });
});

export default route;
