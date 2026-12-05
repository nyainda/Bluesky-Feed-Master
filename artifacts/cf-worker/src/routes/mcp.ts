import { Hono } from "hono";
import type { Env } from "../index";
import { getAgentForTenant, getPublicAgent } from "../lib/bsky-session";
import { getD1BudgetHistory, getFeedStatsCached, refreshFeedStatsCache } from "../lib/d1-metrics";
import { runIndexer } from "../lib/indexer";
import { precomputeFeedRankings, scoreFeedCandidates, type RankingCandidateRow } from "../lib/feed-ranking";
import {
  DEFAULT_FEED_FILTER_CONFIG,
  normalizeRankingMode,
  parseFeedFilterConfig,
  type RankingMode,
} from "../lib/feed-rules";
import { enqueueFollowItems } from "../lib/scheduled-follow";
import { syndicatePost } from "../lib/syndication";
import { getAuthContext, hasScope, type AuthContext, type AuthScope, type HonoAppEnv } from "../middleware/auth";
import { fetchBlueskyTrendsAndPopularFeeds } from "./explore";

const route = new Hono<HonoAppEnv>();

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpToolDef {
  name: string;
  description: string;
  requiredScope: AuthScope;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: "whoami",
    description: "Inspect the authenticated workspace tenant, Bluesky identity, plan, and token scopes.",
    requiredScope: "mcp:use",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_feeds",
    description: "List custom Bluesky feeds owned by the active tenant with cached counts, velocity, ranking mode, and filter config.",
    requiredScope: "feeds:read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "create_feed",
    description: "Create a new custom Bluesky algorithmic feed with initial include keywords and ranking mode.",
    requiredScope: "feeds:write",
    inputSchema: {
      type: "object",
      properties: {
        recordName: { type: "string", description: "URL-safe slug e.g. ai-builders (max 30 chars)" },
        displayName: { type: "string", description: "Human-readable feed title" },
        description: { type: "string", description: "Optional feed description" },
        rankingMode: { type: "string", enum: ["balanced", "chronological", "velocity", "curated", "gravity", "discussion"] },
        keywords: { type: "array", items: { type: "string" } },
      },
      required: ["recordName", "displayName"],
    },
  },
  {
    name: "update_feed_rules",
    description: "Update a feed's rankingMode, filter rules (domains, regex, minWords, maxHashtags, author cap, pinnedPostUris), and include keywords.",
    requiredScope: "feeds:write",
    inputSchema: {
      type: "object",
      properties: {
        feedId: { type: "integer" },
        rankingMode: { type: "string", enum: ["balanced", "chronological", "velocity", "curated", "gravity", "discussion"] },
        filterConfig: { type: "object" },
        includeKeywords: { type: "array", items: { type: "string" } },
      },
      required: ["feedId"],
    },
  },
  {
    name: "simulate_feed_ranking",
    description: "Dry-run a feed ranking configuration against top 60 candidates without writing to D1, returning score breakdown explanations.",
    requiredScope: "feeds:read",
    inputSchema: {
      type: "object",
      properties: {
        feedId: { type: "integer" },
        rankingMode: { type: "string", enum: ["balanced", "chronological", "velocity", "curated", "gravity", "discussion"] },
        filterConfig: { type: "object" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 15 },
      },
      required: ["feedId"],
    },
  },
  {
    name: "query_feed_posts",
    description: "Query ranked skeleton or recent indexed posts for a feed without full-table scans.",
    requiredScope: "feeds:read",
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
    requiredScope: "feeds:write",
    inputSchema: {
      type: "object",
      properties: {
        maxFeeds: { type: "integer", minimum: 1, maximum: 10, default: 3 },
      },
    },
  },
  {
    name: "get_d1_budget",
    description: "Inspect Cloudflare D1 daily rows_read/written vs free-tier limits, cron tick health, and Jetstream cursor lag.",
    requiredScope: "mcp:use",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 1, maximum: 30, default: 7 },
      },
    },
  },
  {
    name: "get_feed_analytics",
    description: "Get top authors, interaction telemetry (sendInteractions), and engagement summary for a feed.",
    requiredScope: "feeds:read",
    inputSchema: {
      type: "object",
      properties: { feedId: { type: "integer" } },
      required: ["feedId"],
    },
  },
  {
    name: "discover_bluesky_trends",
    description: "Fetch live Bluesky trending topics and popular feed generators for feed ideation and cloning.",
    requiredScope: "mcp:use",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 25, default: 12 } },
    },
  },
  {
    name: "compose_bluesky_post",
    description: "Publish a single post or thread directly to Bluesky with optional langs, external link card, quote post, threadgate reply limits, and postgate quote controls.",
    requiredScope: "posts:write",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        threadParts: { type: "array", items: { type: "string" } },
        langs: { type: "array", items: { type: "string" } },
        threadgate: { type: "string", enum: ["everyone", "mentioned", "following", "nobody"] },
        disableQuotes: { type: "boolean" },
        externalCard: {
          type: "object",
          properties: {
            uri: { type: "string" },
            title: { type: "string" },
            description: { type: "string" },
          },
          required: ["uri", "title"],
        },
      },
      required: ["text"],
    },
  },
  {
    name: "schedule_bluesky_post",
    description: "Schedule a post or thread in D1 scheduled_posts for automated future publishing.",
    requiredScope: "posts:write",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        threadParts: { type: "array", items: { type: "string" } },
        scheduledAt: { type: "string" },
      },
      required: ["text", "scheduledAt"],
    },
  },
  {
    name: "inspect_starter_pack_or_list",
    description: "Resolve a Bluesky Starter Pack or List URI into members and optionally sync them into a feed's allowlist.",
    requiredScope: "feeds:write",
    inputSchema: {
      type: "object",
      properties: {
        uri: { type: "string" },
        importToFeedId: { type: "integer" },
      },
      required: ["uri"],
    },
  },
  {
    name: "create_starter_pack",
    description: "Publish a new Bluesky Starter Pack backed by a list of up to 50 member DIDs and optional linked feeds.",
    requiredScope: "audience:write",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        description: { type: "string" },
        memberDids: { type: "array", items: { type: "string" } },
        feedUris: { type: "array", items: { type: "string" } },
      },
      required: ["name", "memberDids"],
    },
  },
  {
    name: "queue_feed_authors_to_follow",
    description: "Mine top active authors from one of your custom feeds and queue unfollowed accounts into Auto-Follow.",
    requiredScope: "audience:write",
    inputSchema: {
      type: "object",
      properties: {
        feedId: { type: "integer" },
        limit: { type: "integer", minimum: 1, maximum: 25, default: 15 },
      },
      required: ["feedId"],
    },
  },
  {
    name: "get_audience_pulse",
    description: "Get publisher account follower stats, latest snapshots, and follow/unfollow queue counts.",
    requiredScope: "mcp:use",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

const TOOL_MAP = new Map(MCP_TOOLS.map((t) => [t.name, t]));

async function assertFeedAccess(env: Env, feedId: number, auth: AuthContext) {
  const row = await env.DB.prepare(
    `SELECT id, tenant_id, record_name, display_name, ranking_mode, filter_config_json
     FROM feeds WHERE id = ?`,
  )
    .bind(feedId)
    .first<{
      id: number;
      tenant_id: string | null;
      record_name: string;
      display_name: string;
      ranking_mode: string;
      filter_config_json: string;
    }>();
  if (!row) throw new Error(`Feed ${feedId} not found`);
  if (auth.role !== "owner" && (row.tenant_id || "default") !== auth.tenantId) {
    throw new Error(`Feed ${feedId} does not belong to tenant ${auth.slug}`);
  }
  return row;
}

export async function executeMcpTool(
  env: Env,
  name: string,
  args: Record<string, unknown> = {},
  auth: AuthContext = {
    authenticated: false,
    tenantId: "default",
    slug: "owner",
    role: "owner",
    plan: "pro",
    displayName: "Workspace Owner",
    authMethod: "open_default",
    scopes: ["*"],
  },
): Promise<unknown> {
  const def = TOOL_MAP.get(name);
  if (!def) throw new Error(`Unknown MCP tool: ${name}`);
  if (!hasScope(auth, def.requiredScope)) {
    throw new Error(`Insufficient scope: tool "${name}" requires scope "${def.requiredScope}"`);
  }

  switch (name) {
    case "whoami":
      return {
        authenticated: auth.authenticated,
        authMethod: auth.authMethod,
        tenantId: auth.tenantId,
        slug: auth.slug,
        role: auth.role,
        plan: auth.plan,
        scopes: auth.scopes,
      };

    case "list_feeds": {
      const [feedsRes, stats] = await Promise.all([
        (auth.role === "owner" && auth.tenantId === "default"
          ? env.DB.prepare(
              `SELECT id, tenant_id, record_name, display_name, description, is_active, ranking_mode, filter_config_json, published_at, updated_at
               FROM feeds ORDER BY id ASC`,
            ).all()
          : env.DB.prepare(
              `SELECT id, tenant_id, record_name, display_name, description, is_active, ranking_mode, filter_config_json, published_at, updated_at
               FROM feeds WHERE tenant_id = ? ORDER BY id ASC`,
            )
              .bind(auth.tenantId)
              .all()) as Promise<
          D1Result<{
            id: number;
            tenant_id: string | null;
            record_name: string;
            display_name: string;
            description: string | null;
            is_active: number;
            ranking_mode: string;
            filter_config_json: string;
            published_at: string | null;
            updated_at: string;
          }>
        >,
        getFeedStatsCached(env),
      ]);
      const byId = new Map(stats.map((s) => [s.feedId, s]));
      return (feedsRes.results ?? []).map((f) => {
        const s = byId.get(f.id);
        return {
          id: f.id,
          tenantId: f.tenant_id || "default",
          recordName: f.record_name,
          displayName: f.display_name,
          description: f.description,
          isActive: Boolean(f.is_active),
          rankingMode: normalizeRankingMode(f.ranking_mode),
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
      const rankingMode = normalizeRankingMode(args.rankingMode);
      if (!recordName || !displayName) throw new Error("recordName and displayName are required");

      const inserted = await env.DB.prepare(
        `INSERT INTO feeds (tenant_id, record_name, display_name, description, ranking_mode, filter_config_json)
         VALUES (?, ?, ?, ?, ?, ?)
         RETURNING id, tenant_id, record_name, display_name, ranking_mode`,
      )
        .bind(auth.tenantId, recordName, displayName, description, rankingMode, JSON.stringify(DEFAULT_FEED_FILTER_CONFIG))
        .first<{ id: number; tenant_id: string; record_name: string; display_name: string; ranking_mode: string }>();

      const kws = Array.isArray(args.keywords) ? args.keywords.map((k) => String(k).trim()).filter(Boolean) : [];
      if (inserted && kws.length > 0) {
        await env.DB.batch(
          kws.map((kw) =>
            env.DB.prepare("INSERT INTO keywords (feed_id, keyword, kind) VALUES (?, ?, 'include')").bind(
              inserted.id,
              kw,
            ),
          ),
        );
      }
      await refreshFeedStatsCache(env);
      return { ok: true, feed: inserted, addedKeywords: kws };
    }

    case "update_feed_rules": {
      const feedId = Number(args.feedId);
      if (!Number.isFinite(feedId) || feedId <= 0) throw new Error("Valid feedId is required");
      const current = await assertFeedAccess(env, feedId, auth);

      const nextMode = args.rankingMode
        ? normalizeRankingMode(args.rankingMode)
        : normalizeRankingMode(current.ranking_mode);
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

    case "simulate_feed_ranking": {
      const feedId = Number(args.feedId);
      const feed = await assertFeedAccess(env, feedId, auth);
      const mode = normalizeRankingMode(args.rankingMode ?? feed.ranking_mode);
      const cfg = parseFeedFilterConfig(
        JSON.stringify({
          ...parseFeedFilterConfig(feed.filter_config_json),
          ...(typeof args.filterConfig === "object" && args.filterConfig ? args.filterConfig : {}),
        }),
      );
      const limit = Math.min(Math.max(Number(args.limit ?? 15), 1), 50);
      const cutoffIso = new Date(Date.now() - 72 * 3_600_000).toISOString();
      const res = await env.DB.prepare(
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
        .bind(feed.record_name, cutoffIso)
        .all<RankingCandidateRow>();

      const scored = scoreFeedCandidates(res.results ?? [], mode, cfg, new Map())
        .slice(0, limit)
        .map((r) => ({
          rank: r.rank,
          uri: r.post.uri,
          author: r.post.author,
          text: r.post.text.slice(0, 180),
          finalScore: Number(r.finalScore.toFixed(4)),
          reason: r.breakdown.reasonSummary,
          breakdown: r.breakdown,
        }));
      return { feedId, mode, simulatedCount: scored.length, posts: scored };
    }

    case "query_feed_posts": {
      const feedId = Number(args.feedId);
      const feed = await assertFeedAccess(env, feedId, auth);
      const mode = args.mode === "recent" ? "recent" : "ranked";
      const limit = Math.min(Math.max(Number(args.limit ?? 20), 1), 50);
      const search = typeof args.search === "string" ? args.search.trim() : "";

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
          `SELECT key, value FROM cron_settings WHERE key IN ('last_cron_tick','cron_last_slot','jetstream_last_run','jetstream_last_indexed','jetstream_last_events')`,
        ).all<{ key: string; value: string }>(),
      ]);
      const kv: Record<string, string> = {};
      for (const r of kvRows.results ?? []) kv[r.key] = r.value;
      return { budget, cron: kv };
    }

    case "get_feed_analytics": {
      const feedId = Number(args.feedId);
      const feed = await assertFeedAccess(env, feedId, auth);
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

    case "discover_bluesky_trends": {
      const limit = Math.min(Math.max(Number(args.limit ?? 12), 1), 25);
      return await fetchBlueskyTrendsAndPopularFeeds(limit);
    }

    case "compose_bluesky_post": {
      const text = String(args.text ?? "").trim();
      if (!text) throw new Error("text is required");
      const threadParts = Array.isArray(args.threadParts)
        ? args.threadParts.map((t) => String(t).trim()).filter(Boolean)
        : [];
      const langs = Array.isArray(args.langs) ? args.langs.map(String).slice(0, 3) : undefined;
      const extCard = args.externalCard as { uri?: string; title?: string; description?: string } | undefined;

      const { RichText } = await import("@atproto/api");
      const agent = await getAgentForTenant(env, auth.tenantId);
      const allTexts = [text, ...threadParts];
      let replyRef: { root: { uri: string; cid: string }; parent: { uri: string; cid: string } } | undefined;
      let rootRef: { uri: string; cid: string } | undefined;
      const uris: string[] = [];

      const embed =
        extCard?.uri && /^https?:\/\//.test(extCard.uri)
          ? {
              $type: "app.bsky.embed.external",
              external: {
                uri: extCard.uri,
                title: extCard.title || extCard.uri,
                description: extCard.description || "",
              },
            }
          : undefined;

      for (let i = 0; i < allTexts.length; i++) {
        const rt = new RichText({ text: allTexts[i] });
        await rt.detectFacets(agent);
        const res = await agent.post({
          text: rt.text,
          facets: rt.facets,
          reply: replyRef,
          langs,
          ...(i === 0 && embed ? { embed: embed as never } : {}),
        });
        uris.push(res.uri);
        if (!rootRef) rootRef = { uri: res.uri, cid: res.cid };
        replyRef = { root: rootRef, parent: { uri: res.uri, cid: res.cid } };
      }

      if (rootRef?.uri && agent.session?.did) {
        const rkey = rootRef.uri.split("/").pop() || "";
        const tg = String(args.threadgate ?? "everyone");
        if (tg !== "everyone" && rkey) {
          const allow: Array<Record<string, unknown>> = [];
          if (tg === "mentioned") allow.push({ $type: "app.bsky.feed.threadgate#mentionRule" });
          else if (tg === "following") allow.push({ $type: "app.bsky.feed.threadgate#followingRule" });
          await agent.com.atproto.repo
            .putRecord({
              repo: agent.session.did,
              collection: "app.bsky.feed.threadgate",
              rkey,
              record: { $type: "app.bsky.feed.threadgate", post: rootRef.uri, allow, createdAt: new Date().toISOString() },
            })
            .catch(() => {});
        }
        if (args.disableQuotes && rkey) {
          await agent.com.atproto.repo
            .putRecord({
              repo: agent.session.did,
              collection: "app.bsky.feed.postgate",
              rkey,
              record: {
                $type: "app.bsky.feed.postgate",
                post: rootRef.uri,
                embeddingRules: [{ $type: "app.bsky.feed.postgate#disableRule" }],
                createdAt: new Date().toISOString(),
              },
            })
            .catch(() => {});
        }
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
        `INSERT INTO scheduled_posts (tenant_id, text, thread_parts, is_thread, scheduled_at, status)
         VALUES (?, ?, ?, ?, ?, 'pending')
         RETURNING id, status, scheduled_at`,
      )
        .bind(
          auth.tenantId,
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
        const f = await assertFeedAccess(env, targetFeedId, auth);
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
      return { uri, listUri, title, memberCount: members.length, members, syncedFeedId };
    }

    case "create_starter_pack": {
      const name = String(args.name ?? "").trim();
      const memberDids = Array.isArray(args.memberDids)
        ? [...new Set(args.memberDids.map(String).filter((d) => d.startsWith("did:")))].slice(0, 50)
        : [];
      if (!name || memberDids.length === 0) {
        throw new Error("name and at least one member DID are required");
      }
      const agent = await getAgentForTenant(env, auth.tenantId);
      const repoDid = agent.session?.did;
      if (!repoDid) throw new Error("Unable to resolve Bluesky repo DID");
      const nowIso = new Date().toISOString();

      const listRes = await agent.com.atproto.repo.createRecord({
        repo: repoDid,
        collection: "app.bsky.graph.list",
        record: {
          $type: "app.bsky.graph.list",
          purpose: "app.bsky.graph.defs#referencelist",
          name,
          description: args.description ? String(args.description).trim() : undefined,
          createdAt: nowIso,
        },
      });

      for (let i = 0; i < memberDids.length; i += 25) {
        await agent.com.atproto.repo.applyWrites({
          repo: repoDid,
          writes: memberDids.slice(i, i + 25).map((did) => ({
            $type: "com.atproto.repo.applyWrites#create",
            collection: "app.bsky.graph.listitem",
            value: { $type: "app.bsky.graph.listitem", subject: did, list: listRes.data.uri, createdAt: nowIso },
          })),
        });
      }

      const feeds = Array.isArray(args.feedUris)
        ? args.feedUris.map(String).filter((u) => u.startsWith("at://")).slice(0, 3).map((uri) => ({ uri }))
        : undefined;

      const spRes = await agent.com.atproto.repo.createRecord({
        repo: repoDid,
        collection: "app.bsky.graph.starterpack",
        record: {
          $type: "app.bsky.graph.starterpack",
          name,
          description: args.description ? String(args.description).trim() : undefined,
          list: listRes.data.uri,
          feeds: feeds && feeds.length > 0 ? feeds : undefined,
          createdAt: nowIso,
        },
      });
      return { ok: true, uri: spRes.data.uri, listUri: listRes.data.uri, memberCount: memberDids.length };
    }

    case "queue_feed_authors_to_follow": {
      const feedId = Number(args.feedId);
      const feed = await assertFeedAccess(env, feedId, auth);
      const limit = Math.min(Math.max(Number(args.limit ?? 15), 1), 25);
      const since7d = new Date(Date.now() - 7 * 86_400_000).toISOString();

      const res = await env.DB.prepare(
        `SELECT p.author AS did FROM post_tags pt
         JOIN indexed_posts p ON p.uri = pt.uri
         WHERE pt.tag = ? AND pt.indexed_at >= ?
         GROUP BY p.author ORDER BY SUM(p.likes + p.reposts) DESC LIMIT ?`,
      )
        .bind(feed.record_name, since7d, limit)
        .all<{ did: string }>();

      const dids = (res.results ?? []).map((r) => r.did).filter((d) => d.startsWith("did:"));
      if (dids.length === 0) return { ok: true, enqueued: 0, skipped: 0 };
      const agent = await getAgentForTenant(env, auth.tenantId);
      const profRes = await agent.getProfiles({ actors: dids });
      const items = profRes.data.profiles
        .filter((p) => p.did !== agent.session?.did && !p.viewer?.following)
        .map((p) => ({
          did: p.did,
          handle: p.handle,
          followersCount: p.followersCount ?? 0,
          market: `feed:${feed.record_name}`,
        }));

      const qRes = await enqueueFollowItems(env, items);
      return { ok: true, discovered: items.length, ...qRes };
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
        tenant: auth.slug,
        snapshots: snapRes.results ?? [],
        followQueue: followQRes.results ?? [],
        unfollowQueue: unfollowQRes.results ?? [],
      };
    }

    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

export async function handleJsonRpcMessage(
  env: Env,
  msg: JsonRpcRequest,
  auth?: AuthContext,
) {
  const { id, method, params = {} } = msg;

  if (method === "notifications/initialized" && (id === undefined || id === null)) {
    return null;
  }

  const effectiveAuth: AuthContext = auth ?? {
    authenticated: false,
    tenantId: "default",
    slug: "owner",
    role: "owner",
    plan: "pro",
    displayName: "Workspace Owner",
    authMethod: "open_default",
    scopes: ["*"],
  };

  try {
    let result: unknown;
    switch (method) {
      case "initialize":
        result = {
          protocolVersion: "2025-03-26",
          serverInfo: { name: "feedforge-mcp", version: "3.0.0" },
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
        result = {
          tools: MCP_TOOLS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        };
        break;
      case "tools/call": {
        const toolName = String(params.name ?? "");
        const toolArgs = (params.arguments as Record<string, unknown> | undefined) ?? {};
        try {
          const data = await executeMcpTool(env, toolName, toolArgs, effectiveAuth);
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
              description: "Tenant custom feeds, rules, and stats cache",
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
          const feeds = await executeMcpTool(env, "list_feeds", {}, effectiveAuth);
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
    version: "3.0.0",
    transport: "streamable-http",
    endpoint: "/mcp",
    oauthProtectedResource: `${new URL(c.req.url).origin}/.well-known/oauth-protected-resource`,
    tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description, scope: t.requiredScope })),
  }),
);

route.post("/mcp", async (c) => {
  const auth = getAuthContext(c);
  if (!hasScope(auth, "mcp:use")) {
    return c.json({ error: "insufficient_scope", message: "mcp:use scope required" }, 403);
  }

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
      await Promise.all(payload.map((item) => handleJsonRpcMessage(c.env, item as JsonRpcRequest, auth)))
    ).filter(Boolean);
    if (responses.length === 0) return c.body(null, 202);
    return c.json(responses);
  }

  const response = await handleJsonRpcMessage(c.env, payload as JsonRpcRequest, auth);
  if (!response) return c.body(null, 202);
  return c.json(response);
});

route.get("/api/mcp/info", (c) => {
  const origin = new URL(c.req.url).origin;
  const endpoint = `${origin}/mcp`;
  const auth = getAuthContext(c);
  const requiresApiKey = Boolean(c.env.ADMIN_API_KEY?.trim()) || auth.authenticated;
  return c.json({
    name: "feedforge-mcp",
    version: "3.0.0",
    protocolVersion: "2025-03-26",
    transport: "streamable-http",
    endpoint,
    oauthProtectedResource: `${origin}/.well-known/oauth-protected-resource`,
    oauthAuthorizationServer: `${origin}/.well-known/oauth-authorization-server`,
    requiresApiKey,
    tools: MCP_TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      scope: t.requiredScope,
      inputSchema: t.inputSchema,
    })),
    clientConfigExample: {
      mcpServers: {
        feedforge: {
          url: endpoint,
          headers: { Authorization: "Bearer <YOUR_FEEDFORGE_MCP_TOKEN>" },
        },
      },
    },
  });
});

export default route;
