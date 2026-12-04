import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import {
  DEFAULT_FEED_FILTER_CONFIG,
  MEDIA_FLAG_IMAGES,
  MEDIA_FLAG_LINK,
  MEDIA_FLAG_QUOTE,
  MEDIA_FLAG_VIDEO,
  evaluateFeedMatch,
  extractPostFeatures,
  parseFeedFilterConfig,
  type CompiledFeedRule,
} from "../src/lib/feed-rules";
import { requireAdminAuth } from "../src/middleware/auth";
import { handleJsonRpcMessage, MCP_TOOLS } from "../src/routes/mcp";
import { dispatchCronTick } from "../src/cron";
import type { Env } from "../src/index";

function createMockD1(queryLog: string[] = []) {
  const mkStmt = (sql: string, boundArgs: unknown[] = []) => {
    const clean = sql.replace(/\s+/g, " ").trim();
    const stmt = {
      bind(...args: unknown[]) {
        return mkStmt(sql, args);
      },
      async first<T = Record<string, unknown>>() {
        queryLog.push(`FIRST: ${clean} [${JSON.stringify(boundArgs)}]`);
        return null as T | null;
      },
      async all<T = Record<string, unknown>>() {
        queryLog.push(`ALL: ${clean} [${JSON.stringify(boundArgs)}]`);
        return { results: [] as T[], success: true, meta: { rows_read: 1, rows_written: 0 } };
      },
      async run() {
        queryLog.push(`RUN: ${clean} [${JSON.stringify(boundArgs)}]`);
        return { success: true, meta: { changes: 0, rows_read: 1, rows_written: 0 } };
      },
    };
    return stmt;
  };

  return {
    prepare(sql: string) {
      return mkStmt(sql, []);
    },
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      return Promise.all(stmts.map((s) => s.run()));
    },
    async exec() {
      return { count: 0, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: createMockD1(),
    FEEDGEN_HOSTNAME: "feeds.example.com",
    FEEDGEN_PUBLISHER_DID: "did:plc:examplepublisher",
    BLUESKY_HANDLE: "example.bsky.social",
    BLUESKY_APP_PASSWORD: "app-password",
    ...overrides,
  };
}

test("parseFeedFilterConfig handles null/invalid JSON safely and normalizes arrays", () => {
  assert.deepEqual(parseFeedFilterConfig(null), DEFAULT_FEED_FILTER_CONFIG);
  assert.deepEqual(parseFeedFilterConfig("{bad json"), DEFAULT_FEED_FILTER_CONFIG);

  const parsed = parseFeedFilterConfig(
    JSON.stringify({
      matchMode: "all",
      excludeKeywords: [" Spam ", ""],
      langs: ["EN", " fr "],
      mediaOnly: "alt_text",
      excludeReplies: true,
      minChars: 42,
      minLikes: 3,
      minAuthorScore: 10,
      allowedAuthors: [" did:plc:abc "],
      blockedAuthors: [" did:plc:bad "],
    }),
  );

  assert.equal(parsed.matchMode, "all");
  assert.deepEqual(parsed.excludeKeywords, ["spam"]);
  assert.deepEqual(parsed.langs, ["en", "fr"]);
  assert.equal(parsed.mediaOnly, "alt_text");
  assert.equal(parsed.excludeReplies, true);
  assert.equal(parsed.minChars, 42);
  assert.equal(parsed.minLikes, 3);
  assert.equal(parsed.minAuthorScore, 10);
  assert.deepEqual(parsed.allowedAuthors, ["did:plc:abc"]);
  assert.deepEqual(parsed.blockedAuthors, ["did:plc:bad"]);
});

test("extractPostFeatures detects media flags, alt text, replies, and langs", () => {
  const imgWithAlt = extractPostFeatures({
    langs: ["EN", "ja"],
    reply: { root: {}, parent: {} },
    embed: {
      $type: "app.bsky.embed.recordWithMedia",
      record: { uri: "at://did:plc:x/app.bsky.feed.post/1" },
      media: {
        $type: "app.bsky.embed.images",
        images: [{ alt: "Architecture diagram" }],
      },
    },
  });

  assert.equal(imgWithAlt.langs, "en,ja");
  assert.equal(imgWithAlt.isReply, 1);
  assert.equal(imgWithAlt.hasAltText, 1);
  assert.ok((imgWithAlt.hasMedia & MEDIA_FLAG_IMAGES) !== 0);
  assert.ok((imgWithAlt.hasMedia & MEDIA_FLAG_QUOTE) !== 0);

  const videoAndLink = extractPostFeatures({
    embed: { $type: "app.bsky.embed.video", video: {} },
  });
  assert.ok((videoAndLink.hasMedia & MEDIA_FLAG_VIDEO) !== 0);
  assert.equal(videoAndLink.hasAltText, 0);

  const linkOnly = extractPostFeatures({
    embed: { $type: "app.bsky.embed.external", external: { uri: "https://example.com" } },
  });
  assert.ok((linkOnly.hasMedia & MEDIA_FLAG_LINK) !== 0);
});

test("evaluateFeedMatch enforces allowlist, blocklist, exclusions, mediaOnly, and matchMode", () => {
  const baseRule: CompiledFeedRule = {
    feedId: 1,
    recordName: "ai-builders",
    includeKeywords: ["mcp", "agent"],
    excludeKeywords: ["airdrop"],
    allowedAuthorsSet: new Set(["did:plc:vip"]),
    blockedAuthorsSet: new Set(["did:plc:spammer"]),
    config: {
      ...DEFAULT_FEED_FILTER_CONFIG,
      matchMode: "all",
      langs: ["en"],
      mediaOnly: "alt_text",
      excludeReplies: true,
      minChars: 20,
    },
  };

  const goodFeatures = {
    langs: "en",
    hasMedia: MEDIA_FLAG_IMAGES,
    hasAltText: 1,
    isReply: 0,
  };

  // Matches both keywords + alt text + lang + length
  assert.equal(
    evaluateFeedMatch("building an mcp agent with bluesky feeds", 41, "did:plc:user1", goodFeatures, baseRule),
    true,
  );

  // Blocked author rejected even if content matches
  assert.equal(
    evaluateFeedMatch("building an mcp agent with bluesky feeds", 41, "did:plc:spammer", goodFeatures, baseRule),
    false,
  );

  // Excluded keyword rejected
  assert.equal(
    evaluateFeedMatch("building an mcp agent crypto airdrop now!", 41, "did:plc:user1", goodFeatures, baseRule),
    false,
  );

  // Missing alt text rejected by mediaOnly = "alt_text"
  assert.equal(
    evaluateFeedMatch(
      "building an mcp agent with bluesky feeds",
      41,
      "did:plc:user1",
      { ...goodFeatures, hasAltText: 0 },
      baseRule,
    ),
    false,
  );

  // Only one keyword fails when matchMode = "all", unless author is allowlisted
  assert.equal(
    evaluateFeedMatch("building a brand new mcp server today!", 40, "did:plc:user1", goodFeatures, baseRule),
    false,
  );
  assert.equal(
    evaluateFeedMatch("shipping something cool today for builders!", 43, "did:plc:vip", goodFeatures, baseRule),
    true,
  );
});

test("requireAdminAuth allows public routes and verifies Bearer / X-API-Key when configured", async () => {
  const app = new Hono<{ Bindings: Env }>();
  app.use("/api/*", requireAdminAuth);
  app.get("/api/healthz", (c) => c.json({ ok: true }));
  app.get("/api/auth/status", (c) => c.json({ authRequired: true }));
  app.get("/api/feeds/7/rss", (c) => c.text("<rss/>"));
  app.get("/api/feeds", (c) => c.json({ feeds: [] }));

  const protectedEnv = makeEnv({ ADMIN_API_KEY: "top-secret-key" });

  // Public routes remain open
  assert.equal((await app.request("http://localhost/api/healthz", {}, protectedEnv)).status, 200);
  assert.equal((await app.request("http://localhost/api/auth/status", {}, protectedEnv)).status, 200);
  assert.equal((await app.request("http://localhost/api/feeds/7/rss", {}, protectedEnv)).status, 200);

  // Private route blocks unauthenticated & bad token
  assert.equal((await app.request("http://localhost/api/feeds", {}, protectedEnv)).status, 401);
  assert.equal(
    (
      await app.request(
        "http://localhost/api/feeds",
        { headers: { Authorization: "Bearer wrong" } },
        protectedEnv,
      )
    ).status,
    401,
  );

  // Valid Bearer & X-API-Key succeed
  assert.equal(
    (
      await app.request(
        "http://localhost/api/feeds",
        { headers: { Authorization: "Bearer top-secret-key" } },
        protectedEnv,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await app.request(
        "http://localhost/api/feeds",
        { headers: { "X-API-Key": "top-secret-key" } },
        protectedEnv,
      )
    ).status,
    200,
  );

  // Open mode when ADMIN_API_KEY is unset
  assert.equal((await app.request("http://localhost/api/feeds", {}, makeEnv())).status, 200);
});

test("MCP JSON-RPC handler supports initialize, tools/list, resources/list, and tools/call", async () => {
  const env = makeEnv();

  const initRes = await handleJsonRpcMessage(env, { jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.equal((initRes as { result: { serverInfo: { name: string } } }).result.serverInfo.name, "feedforge-mcp");

  const notifRes = await handleJsonRpcMessage(env, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notifRes, null);

  const toolsRes = (await handleJsonRpcMessage(env, { jsonrpc: "2.0", id: 2, method: "tools/list" })) as {
    result: { tools: typeof MCP_TOOLS };
  };
  assert.equal(toolsRes.result.tools.length, MCP_TOOLS.length);
  assert.ok(toolsRes.result.tools.some((t) => t.name === "get_d1_budget"));

  const callRes = (await handleJsonRpcMessage(env, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "get_d1_budget", arguments: { days: 7 } },
  })) as { result: { content: Array<{ text: string }>; isError: boolean } };
  assert.equal(callRes.result.isError, false);
  const parsedBudget = JSON.parse(callRes.result.content[0].text);
  assert.equal(parsedBudget.budget.limits.rowsReadPerDay, 5_000_000);

  const errRes = (await handleJsonRpcMessage(env, {
    jsonrpc: "2.0",
    id: 4,
    method: "nonexistent/method",
  })) as { error: { code: number } };
  assert.equal(errRes.error.code, -32601);
});

test("dispatchCronTick rotates cleanly between Jetstream even ticks and 4 odd job slots", async () => {
  const queryLog: string[] = [];
  // Empty DB tables cause Bluesky jobs to early-exit without network calls
  const env = { ...makeEnv(), DB: createMockD1(queryLog) };

  const evenRes = await dispatchCronTick(env, 0);
  assert.equal(evenRes.slot, "jetstream");

  const slot0 = await dispatchCronTick(env, 1 * 180_000);
  assert.equal(slot0.slot, "content_indexer");

  const slot1 = await dispatchCronTick(env, 3 * 180_000);
  assert.equal(slot1.slot, "content_ranking");

  const slot2 = await dispatchCronTick(env, 5 * 180_000);
  assert.equal(slot2.slot, "social_follow");

  const slot3 = await dispatchCronTick(env, 7 * 180_000);
  assert.equal(slot3.slot, "maintenance");

  assert.ok(queryLog.some((q) => q.includes("cron_last_slot")));
});
