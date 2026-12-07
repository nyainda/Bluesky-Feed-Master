import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import {
  DEFAULT_FEED_FILTER_CONFIG,
  MEDIA_FLAG_IMAGES,
  MEDIA_FLAG_LINK,
  MEDIA_FLAG_QUOTE,
  MEDIA_FLAG_VIDEO,
  clampPostTimestamp,
  compileRegexPatterns,
  evaluateFeedMatch,
  extractPostFeatures,
  parseFeedFilterConfig,
  type CompiledFeedRule,
} from "../src/lib/feed-rules";
import { scoreFeedCandidates, type RankingCandidateRow } from "../src/lib/feed-ranking";
import {
  base64UrlEncode,
  decryptSecret,
  encryptSecret,
  hashPasswordPBKDF2,
  verifyPasswordPBKDF2,
  verifyPkceS256,
} from "../src/lib/crypto";
import { requireAdminAuth, type AuthContext } from "../src/middleware/auth";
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
    linkDomains: "github.com",
    wordCount: 8,
    hashtagCount: 1,
    rootUri: null,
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

test("V3 crypto helpers verify PBKDF2 passwords, AES-256-GCM secrets, and PKCE S256", async () => {
  const hash = await hashPasswordPBKDF2("super-secure-pass-123");
  assert.ok(hash.startsWith("pbkdf2_sha256:100000:"));
  assert.equal(await verifyPasswordPBKDF2("super-secure-pass-123", hash), true);
  assert.equal(await verifyPasswordPBKDF2("wrong-password", hash), false);

  const cipher = await encryptSecret("abcd-1234-efgh-5678", "seed-secret-key");
  assert.ok(cipher.startsWith("gcm1:"));
  assert.equal(await decryptSecret(cipher, "seed-secret-key"), "abcd-1234-efgh-5678");

  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = base64UrlEncode(new Uint8Array(digest));
  assert.equal(await verifyPkceS256(verifier, challenge), true);
  assert.equal(await verifyPkceS256("tampered", challenge), false);
});

test("V3 evaluateFeedMatch enforces domain filters, regex patterns, hashtag cap, and minWords", () => {
  const rule: CompiledFeedRule = {
    feedId: 9,
    recordName: "systems-papers",
    includeKeywords: [],
    excludeKeywords: [],
    compiledRegexes: compileRegexPatterns(["^release\\s+v\\d+"]),
    allowedAuthorsSet: new Set(),
    blockedAuthorsSet: new Set(),
    config: {
      ...DEFAULT_FEED_FILTER_CONFIG,
      includeDomains: ["arxiv.org", "github.com"],
      excludeDomains: ["spam.example"],
      maxHashtags: 3,
      minWords: 5,
      minChars: 20,
    },
  };

  const passFeatures = extractPostFeatures({
    text: "Release v2 of our distributed index engine on GitHub",
    langs: ["en"],
    embed: { $type: "app.bsky.embed.external", external: { uri: "https://github.com/nyainda/Bluesky-Feed-Master" } },
  });
  assert.equal(
    evaluateFeedMatch("release v2 of our distributed index engine on github", 54, "did:plc:dev", passFeatures, rule),
    true,
  );

  // Blocked hashtag spam (>3 hashtags)
  const spamFeatures = extractPostFeatures({
    text: "Release v2 now #ai #ml #tech #crypto #spam check this out",
    langs: ["en"],
    embed: { $type: "app.bsky.embed.external", external: { uri: "https://github.com/org/repo" } },
  });
  assert.equal(
    evaluateFeedMatch("release v2 now #ai #ml #tech #crypto #spam check this out", 57, "did:plc:dev", spamFeatures, rule),
    false,
  );

  // Domain mismatch
  const wrongDomain = extractPostFeatures({
    text: "Release v2 now on some random site with cool notes",
    langs: ["en"],
    embed: { $type: "app.bsky.embed.external", external: { uri: "https://randomsite.org/post" } },
  });
  assert.equal(
    evaluateFeedMatch("release v2 now on some random site with cool notes", 50, "did:plc:dev", wrongDomain, rule),
    false,
  );
});

test("V3 scoreFeedCandidates applies gravity, discussion boost, near-dup suppression, and author cap", () => {
  const now = new Date().toISOString();
  const rows: RankingCandidateRow[] = [
    {
      uri: "at://did:plc:a/app.bsky.feed.post/1",
      author: "did:plc:a",
      text: "Deep dive on distributed worker consensus and indexing latency",
      indexed_at: now,
      likes: 40,
      reposts: 12,
      replies: 18,
      quotes: 6,
      has_media: 1,
      has_alt_text: 1,
      hashtag_count: 1,
      author_score: 50,
    },
    {
      uri: "at://did:plc:a/app.bsky.feed.post/2",
      author: "did:plc:a",
      text: "Another quick follow-up note from the same author on indexing",
      indexed_at: now,
      likes: 15,
      reposts: 2,
      replies: 1,
      quotes: 0,
      has_media: 0,
      has_alt_text: 0,
      hashtag_count: 0,
      author_score: 50,
    },
    {
      uri: "at://did:plc:b/app.bsky.feed.post/3",
      author: "did:plc:b",
      text: "Deep dive on distributed worker consensus and indexing latency",
      indexed_at: now,
      likes: 5,
      reposts: 0,
      replies: 0,
      quotes: 0,
      has_media: 0,
      has_alt_text: 0,
      hashtag_count: 0,
      author_score: 10,
    },
  ];

  const ranked = scoreFeedCandidates(
    rows,
    "discussion",
    { ...DEFAULT_FEED_FILTER_CONFIG, maxPostsPerAuthor: 1 },
    new Map(),
  );

  // Author did:plc:a capped to 1 post! Near-dup post from did:plc:b still scored cleanly without duplicate crash.
  const authorACount = ranked.filter((r) => r.post.author === "did:plc:a").length;
  assert.equal(authorACount, 1);
  assert.equal(ranked[0].post.uri, "at://did:plc:a/app.bsky.feed.post/1");
  assert.ok(typeof ranked[0].breakdown.reasonSummary === "string");
});

test("V3 MCP handler enforces scoped permissions per tenant token", async () => {
  const env = makeEnv();
  const readOnlyAuth: AuthContext = {
    authenticated: true,
    tenantId: "tenant-123",
    slug: "reader",
    role: "member",
    plan: "free",
    displayName: "Read Only Reader",
    authMethod: "api_token",
    scopes: ["mcp:use", "feeds:read"],
  };

  const whoamiRes = (await handleJsonRpcMessage(
    env,
    { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "whoami", arguments: {} } },
    readOnlyAuth,
  )) as { result: { isError: boolean; content: Array<{ text: string }> } };
  assert.equal(whoamiRes.result.isError, false);
  const whoamiData = JSON.parse(whoamiRes.result.content[0].text);
  assert.equal(whoamiData.tenantId, "tenant-123");

  const deniedWrite = (await handleJsonRpcMessage(
    env,
    {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "create_feed", arguments: { record_name: "test", display_name: "Test" } },
    },
    readOnlyAuth,
  )) as { result: { isError: boolean; content: Array<{ text: string }> } };
  assert.equal(deniedWrite.result.isError, true);
  assert.ok(deniedWrite.result.content[0].text.includes("feeds:write"));
});

test("clampPostTimestamp rejects future/spoofed spam timestamps cleanly", () => {
  const fallback = "2026-12-07T10:00:00.000Z";
  const nowMs = Date.parse(fallback);
  assert.equal(clampPostTimestamp("3002-00-00T12:35:33.532Z", fallback, nowMs), fallback);
  assert.equal(clampPostTimestamp("2099-05-01T00:00:00.000Z", fallback, nowMs), fallback);
  assert.equal(clampPostTimestamp("not-a-date", fallback, nowMs), fallback);
  assert.equal(clampPostTimestamp("2026-12-07T09:50:00.000Z", fallback, nowMs), "2026-12-07T09:50:00.000Z");
});
