import { Hono, type Context } from "hono";
import {
  enqueueScheduledUnfollowItems,
  getScheduledUnfollowStatus,
  clearScheduledUnfollowQueue,
} from "../lib/scheduled-unfollow";
import { enqueueFollowItems } from "../lib/scheduled-follow";
import { getAutoFollowSettings } from "../lib/auto-follow";
import { getAgentForTenant, getPublicAgent } from "../lib/bsky-session";
import { getAuthContext, hasScope, type AuthScope, type HonoAppEnv } from "../middleware/auth";

const route = new Hono<HonoAppEnv>();

async function requireTenantAgent(c: Context<HonoAppEnv>, scope: AuthScope = "audience:write") {
  const auth = getAuthContext(c);
  if (!hasScope(auth, scope)) {
    return { error: c.json({ error: `Missing required scope: ${scope}` }, 403) };
  }
  try {
    const agent = await getAgentForTenant(c.env, auth.tenantId);
    return {
      agent,
      auth,
      actorDid: agent.session?.did ?? c.env.FEEDGEN_PUBLISHER_DID,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { error: c.json({ error: message }, 400) };
  }
}

async function resolveTenantActorDid(c: Context<HonoAppEnv>): Promise<string | null> {
  const auth = getAuthContext(c);
  if (auth.tenantId !== "default") {
    try {
      const row = await c.env.DB.prepare(
        "SELECT bsky_did, bsky_handle FROM tenants WHERE id = ?",
      ).bind(auth.tenantId).first<{ bsky_did: string | null; bsky_handle: string | null }>();
      if (row?.bsky_did) return row.bsky_did;
      if (row?.bsky_handle) return row.bsky_handle;
    } catch { /* fallback */ }
  }
  return c.env.FEEDGEN_PUBLISHER_DID || null;
}

// Bluesky getFollowers/getFollows return ProfileView which has NO followersCount/followsCount.
// Those fields only exist on ProfileViewDetailed, returned by getProfiles. Batch-fetch to enrich.
async function batchGetProfileDetails(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  agent: any,
  dids: string[]
): Promise<Map<string, { followersCount: number; followsCount: number }>> {
  const map = new Map<string, { followersCount: number; followsCount: number }>();
  if (dids.length === 0) return map;
  const batches: string[][] = [];
  for (let i = 0; i < dids.length; i += 25) batches.push(dids.slice(i, i + 25));
  const results = await Promise.all(
    batches.map((batch) => agent.getProfiles({ actors: batch }).catch(() => null))
  );
  for (const result of results) {
    if (!result) continue;
    for (const p of result.data.profiles) {
      map.set(p.did, { followersCount: p.followersCount ?? 0, followsCount: p.followsCount ?? 0 });
    }
  }
  return map;
}

route.get("/bluesky/followers", async (c) => {
  const publisherDid = await resolveTenantActorDid(c);
  if (!publisherDid) return c.json({ error: "FEEDGEN_PUBLISHER_DID not configured" }, 404);

  try {
    const agent = getPublicAgent();
    const cursor = c.req.query("cursor");
    const limit = Math.min(parseInt(c.req.query("limit") || "50", 10), 100);

    const result = await agent.getFollowers({ actor: publisherDid, limit, cursor });
    // getFollowers returns ProfileView[] (no counts) — enrich with ProfileViewDetailed via getProfiles
    const details = await batchGetProfileDetails(agent, result.data.followers.map((f) => f.did));
    return c.json({
      users: result.data.followers.map((f) => {
        const d = details.get(f.did);
        return {
          did: f.did,
          handle: f.handle,
          displayName: f.displayName ?? null,
          avatar: f.avatar ?? null,
          description: f.description ?? null,
          followersCount: d?.followersCount ?? 0,
          followsCount: d?.followsCount ?? 0,
          followedAt: null,
        };
      }),
      cursor: result.data.cursor,
    });
  } catch (err) {
    console.error("Failed to fetch followers:", err);
    return c.json({ error: "Failed to fetch followers" }, 500);
  }
});

route.get("/bluesky/following", async (c) => {
  const ctx = await requireTenantAgent(c, "feeds:read");
  if ("error" in ctx) return ctx.error;
  const { agent, actorDid } = ctx;
  if (!actorDid) return c.json({ error: "FEEDGEN_PUBLISHER_DID not configured" }, 404);

  try {
    const cursor = c.req.query("cursor");
    const limit = Math.min(parseInt(c.req.query("limit") || "50", 10), 100);

    const result = await agent.getFollows({ actor: actorDid, limit, cursor });
    // getFollows returns ProfileView[] (no counts) — enrich with ProfileViewDetailed via getProfiles
    const details = await batchGetProfileDetails(agent, result.data.follows.map((f) => f.did));
    return c.json({
      users: result.data.follows.map((f) => {
        const d = details.get(f.did);
        return {
          did: f.did,
          handle: f.handle,
          displayName: f.displayName ?? null,
          avatar: f.avatar ?? null,
          description: f.description ?? null,
          followersCount: d?.followersCount ?? 0,
          followsCount: d?.followsCount ?? 0,
          followedAt: null,
          followUri: f.viewer?.following ?? null,
        };
      }),
      cursor: result.data.cursor,
    });
  } catch (err) {
    console.error("Failed to fetch following:", err);
    return c.json({ error: "Failed to fetch following" }, 500);
  }
});

route.post("/bluesky/follow", async (c) => {
  const ctx = await requireTenantAgent(c, "audience:write");
  if ("error" in ctx) return ctx.error;
  const { agent } = ctx;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const { did } = body as Record<string, unknown>;
  if (!did) return c.json({ error: "did is required" }, 400);

  try {
    await agent.follow(String(did));
    return c.json({ success: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: "Failed to follow user", message }, 500);
  }
});

route.post("/bluesky/unfollow", async (c) => {
  const ctx = await requireTenantAgent(c, "audience:write");
  if ("error" in ctx) return ctx.error;
  const { agent } = ctx;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const { followUri } = body as Record<string, unknown>;
  if (!followUri) return c.json({ error: "followUri is required" }, 400);

  try {
    await agent.deleteFollow(String(followUri));
    return c.json({ success: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: "Failed to unfollow user", message }, 500);
  }
});

route.post("/bluesky/bulk-follow", async (c) => {
  const ctx = await requireTenantAgent(c, "audience:write");
  if ("error" in ctx) return ctx.error;
  const { agent } = ctx;

  let body: unknown;
  try { body = await c.req.json(); } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const { dids } = body as Record<string, unknown>;
  if (!Array.isArray(dids) || dids.length === 0) {
    return c.json({ error: "dids must be a non-empty array" }, 400);
  }

  // For small batches (≤ 25): follow directly — same fast path as manual follow.
  // For larger batches: follow the first 25 immediately, queue the rest for cron drain.
  const DIRECT_LIMIT = 25;
  const directDids = dids.slice(0, DIRECT_LIMIT).map(String);
  const queueDids  = dids.slice(DIRECT_LIMIT).map(String);

  let succeeded = 0;
  let failed = 0;

  for (const did of directDids) {
    try {
      await agent.follow(did);
      succeeded++;
    } catch (err) {
      console.error(`[bulk-follow] direct follow failed did=${did}:`, err);
      failed++;
    }
  }

  let enqueued = 0;
  let skipped  = 0;
  if (queueDids.length > 0) {
    const { enqueueFollowItems, ensureFollowQueueTable } = await import("../lib/scheduled-follow");
    await ensureFollowQueueTable(c.env);
    const items = queueDids.map((did) => ({ did, handle: "", followersCount: 0, market: "bulk" }));
    const result = await enqueueFollowItems(c.env, items);
    enqueued = result.enqueued;
    skipped  = result.skipped;
  }

  const msg = queueDids.length > 0
    ? `${succeeded} followed instantly, ${failed} failed. ${enqueued} more queued for cron drain (${skipped} already tracked).`
    : `${succeeded} followed instantly, ${failed} failed.`;

  return c.json({ succeeded, failed, enqueued, skipped, message: msg });
});

route.post("/bluesky/bulk-unfollow", async (c) => {
  const ctx = await requireTenantAgent(c, "audience:write");
  if ("error" in ctx) return ctx.error;
  const { agent } = ctx;

  let body: unknown;
  try { body = await c.req.json(); } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const { dids, followUris } = body as Record<string, unknown>;

  if ((!Array.isArray(dids) || dids.length === 0) && (!Array.isArray(followUris) || followUris.length === 0)) {
    return c.json({ error: "dids or followUris must be a non-empty array" }, 400);
  }

  // Build a unified list of { did, followUri } pairs
  const allItems: Array<{ did: string; followUri: string | null }> = [];
  if (Array.isArray(followUris) && followUris.length > 0) {
    const didArr = Array.isArray(dids) ? dids.map(String) : [];
    followUris.forEach((uri, i) => {
      allItems.push({ did: didArr[i] ?? `bulk-${i}`, followUri: String(uri) });
    });
  } else if (Array.isArray(dids)) {
    dids.forEach((did) => allItems.push({ did: String(did), followUri: null }));
  }

  // Filter out whitelisted VIP accounts before touching Bluesky!
  let whitelistSet = new Set<string>();
  try {
    const wlRows = await c.env.DB.prepare(
      "SELECT did FROM auto_unfollow_whitelist WHERE tenant_id = ?",
    ).bind(ctx.auth.tenantId).all<{ did: string }>();
    whitelistSet = new Set(wlRows.results.map((r) => r.did));
  } catch { /* whitelist table not migrated yet */ }
  const filteredItems = allItems.filter((item) => !whitelistSet.has(item.did));

  // For small batches (≤ 30 with URIs, ≤ 15 without): unfollow directly — same fast path as
  // manual unfollow. For larger batches: unfollow first chunk instantly, queue the rest.
  const hasUris    = filteredItems.some(i => i.followUri);
  const DIRECT_LIMIT = hasUris ? 30 : 15;
  const directItems = filteredItems.slice(0, DIRECT_LIMIT);
  const queueItems  = filteredItems.slice(DIRECT_LIMIT);

  let succeeded = 0;
  let failed    = 0;

  for (const item of directItems) {
    try {
      let uri = item.followUri;
      if (!uri) {
        const profile = await agent.getProfile({ actor: item.did });
        uri = profile.data.viewer?.following ?? null;
      }
      if (uri) await agent.deleteFollow(uri);
      succeeded++;
    } catch (err) {
      console.error(`[bulk-unfollow] direct unfollow failed did=${item.did}:`, err);
      failed++;
    }
  }

  let enqueued = 0;
  let skipped  = 0;
  if (queueItems.length > 0) {
    const { enqueueScheduledUnfollowItems, ensureScheduledUnfollowTable } = await import("../lib/scheduled-unfollow");
    await ensureScheduledUnfollowTable(c.env);
    const result = await enqueueScheduledUnfollowItems(c.env, queueItems);
    enqueued = result.enqueued;
    skipped  = result.skipped;
  }

  const msg = queueItems.length > 0
    ? `${succeeded} unfollowed instantly, ${failed} failed. ${enqueued} more queued for cron drain (${skipped} already tracked).`
    : `${succeeded} unfollowed instantly, ${failed} failed.`;

  return c.json({ succeeded, failed, enqueued, skipped, message: msg });
});

route.post("/bluesky/unfollow-non-followers", async (c) => {
  const ctx = await requireTenantAgent(c, "audience:write");
  if ("error" in ctx) return ctx.error;
  const { agent } = ctx;

  let withinDays = 90;
  try {
    const body = await c.req.json() as Record<string, unknown>;
    if (typeof body.withinDays === "number" && body.withinDays > 0) withinDays = body.withinDays;
  } catch { /* no body — use default */ }

  // Query auto_follow_log for accounts followed within the window that never followed back
  const { ensureFollowQueueTable } = await import("../lib/scheduled-follow");
  await ensureFollowQueueTable(c.env);

  let rows: { results: Array<{ did: string; handle: string }> };
  try {
    rows = await c.env.DB.prepare(
      `SELECT did, handle FROM auto_follow_log
       WHERE follow_back_status != 'followed'
         AND datetime(followed_at, '+' || ? || ' days') > datetime('now', '-' || ? || ' days')
       ORDER BY followed_at ASC`
    ).bind(withinDays, withinDays).all<{ did: string; handle: string }>();
  } catch {
    return c.json({ error: "Failed to query follow log" }, 500);
  }

  // Exclude VIP whitelisted accounts
  let whitelistSet = new Set<string>();
  try {
    const wlRows = await c.env.DB.prepare(
      "SELECT did FROM auto_unfollow_whitelist WHERE tenant_id = ?",
    ).bind(ctx.auth.tenantId).all<{ did: string }>();
    whitelistSet = new Set(wlRows.results.map((r) => r.did));
  } catch { /* whitelist table optional */ }
  const nonWhitelisted = rows.results.filter((r) => !whitelistSet.has(r.did));

  if (nonWhitelisted.length === 0) {
    return c.json({ succeeded: 0, failed: 0, errors: [], message: `No non-followers found in the last ${withinDays} days.` });
  }

  // Unfollow directly up to 25, queue the rest
  const DIRECT_LIMIT = 25;
  const directRows = nonWhitelisted.slice(0, DIRECT_LIMIT);
  const queueRows  = nonWhitelisted.slice(DIRECT_LIMIT);

  let succeeded = 0;
  let failed    = 0;

  for (const row of directRows) {
    try {
      const profile = await agent.getProfile({ actor: row.did });
      const uri = profile.data.viewer?.following ?? null;
      if (uri) {
        await agent.deleteFollow(uri);
        succeeded++;
      } else {
        // Not following anymore — count as done
        succeeded++;
      }
    } catch (err) {
      console.error(`[unfollow-non-followers] failed did=${row.did}:`, err);
      failed++;
    }
  }

  let enqueued = 0;
  let skipped  = 0;
  if (queueRows.length > 0) {
    const { enqueueScheduledUnfollowItems, ensureScheduledUnfollowTable } = await import("../lib/scheduled-unfollow");
    await ensureScheduledUnfollowTable(c.env);
    const result = await enqueueScheduledUnfollowItems(
      c.env,
      queueRows.map(r => ({ did: r.did, followUri: null }))
    );
    enqueued = result.enqueued;
    skipped  = result.skipped;
  }

  const total = rows.results.length;
  const msg = queueRows.length > 0
    ? `${succeeded} unfollowed instantly from ${total} non-followers (last ${withinDays}d). ${enqueued} more queued for cron.`
    : `${succeeded} non-followers unfollowed instantly (last ${withinDays}d), ${failed} failed.`;

  return c.json({ succeeded, failed, errors: [], enqueued, skipped, message: msg });
});

/**
 * Starts a cursor-based "queue all following" scan.
 * Sets a flag + empty cursor in D1 and returns immediately.
 * The feedforge-cron worker picks this up every 3 minutes and processes
 * 20 pages (2 000 accounts) per tick, saving the cursor after every 5 pages.
 * If CF kills the cron mid-tick, the next tick resumes at the last saved cursor.
 * 51k following ÷ 2k/tick = ~26 ticks = ~78 min total, zero data loss.
 */
route.post("/bluesky/queue-all-following", async (c) => {
  try {
    const { startQueueAllScan } = await import("../lib/queue-all-scan");
    await startQueueAllScan(c.env);
    return c.json({ ok: true, message: "Scan started — the cron will process 2,000 accounts every 3 minutes until all are queued." });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

/** Cancels an in-progress queue-all scan. */
route.delete("/bluesky/queue-all-following", async (c) => {
  try {
    const { cancelQueueAllScan } = await import("../lib/queue-all-scan");
    await cancelQueueAllScan(c.env);
    return c.json({ ok: true, message: "Scan cancelled." });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

/** Combined status for the mass-unfollow campaign: scan progress + queue drain status + last drain telemetry. */
route.get("/bluesky/unfollow-campaign/status", async (c) => {
  try {
    const { getQueueAllStatus } = await import("../lib/queue-all-scan");
    const { getScheduledUnfollowStatus } = await import("../lib/scheduled-unfollow");
    const [scan, queue] = await Promise.all([
      getQueueAllStatus(c.env),
      getScheduledUnfollowStatus(c.env),
    ]);

    // Drain telemetry written by runScheduledUnfollow each tick
    const telRows = await c.env.DB.prepare(
      `SELECT key, value FROM cron_settings
       WHERE key IN (
         'last_drain_at','last_drain_done','last_drain_failed','last_drain_error',
         'last_drain_attempted_at','last_drain_skip_reason','last_cron_tick'
       )`,
    ).all<{ key: string; value: string }>().catch(() => ({ results: [] as { key: string; value: string }[] }));

    const tel: Record<string, string> = {};
    for (const r of telRows.results) tel[r.key] = r.value;

    const lastDrain = {
      at:          tel["last_drain_at"]           ?? null,
      done:        parseInt(tel["last_drain_done"]   ?? "0", 10) || 0,
      failed:      parseInt(tel["last_drain_failed"] ?? "0", 10) || 0,
      error:       tel["last_drain_error"]         ?? null,
      attemptedAt: tel["last_drain_attempted_at"]  ?? null,
      skipReason:  tel["last_drain_skip_reason"]   ?? null,
    };
    const lastCronTick = tel["last_cron_tick"] ?? null;

    // Lifetime counter — survives queue clears
    const totalRow = await c.env.DB.prepare(
      "SELECT value FROM cron_settings WHERE key = 'total_unfollowed_ever'"
    ).first<{ value: string }>().catch(() => null);
    const totalUnfollowedEver = parseInt(totalRow?.value ?? "0", 10) || 0;

    // Last 14 days daily counts for sparkline chart
    const last14 = Array.from({ length: 14 }, (_, i) => {
      const d = new Date(Date.now() - i * 86_400_000);
      return d.toISOString().slice(0, 10);
    });
    const dailyKeys = last14.map(d => `unfollow_daily_${d}`);
    const placeholderStr = dailyKeys.map(() => "?").join(",");
    const dailyRows = await c.env.DB.prepare(
      `SELECT key, value FROM cron_settings WHERE key IN (${placeholderStr})`
    ).bind(...dailyKeys).all<{ key: string; value: string }>().catch(() => ({ results: [] as { key: string; value: string }[] }));
    const dailyMap = new Map(dailyRows.results.map(r => [r.key, parseInt(r.value, 10) || 0]));
    const dailyCounts = last14.reverse().map(d => ({
      date: d.slice(5),           // MM-DD for display
      count: dailyMap.get(`unfollow_daily_${d}`) ?? 0,
    }));

    // Last 24h hourly counts for the live rate chart
    const last24h = Array.from({ length: 24 }, (_, i) => {
      const h = new Date(Date.now() - i * 3_600_000);
      return h.toISOString().slice(0, 13); // YYYY-MM-DDTHH
    });
    const hourlyKeys = last24h.map(h => `unfollow_hourly_${h}`);
    const hourlyPlaceholder = hourlyKeys.map(() => "?").join(",");
    const hourlyRows = await c.env.DB.prepare(
      `SELECT key, value FROM cron_settings WHERE key IN (${hourlyPlaceholder})`
    ).bind(...hourlyKeys).all<{ key: string; value: string }>().catch(() => ({ results: [] as { key: string; value: string }[] }));
    const hourlyMap = new Map(hourlyRows.results.map(r => [r.key, parseInt(r.value, 10) || 0]));
    const hourlyCounts = last24h.reverse().map(h => ({
      hour: h.slice(11) + ":00",  // HH:00 for display
      count: hourlyMap.get(`unfollow_hourly_${h}`) ?? 0,
    }));

    // Rate limit cooldown — if set and still in the future, surface it to the UI
    const rlRow = await c.env.DB.prepare(
      "SELECT value FROM cron_settings WHERE key = 'rate_limit_until'"
    ).first<{ value: string }>().catch(() => null);
    const rateLimitUntil = (rlRow?.value && new Date(rlRow.value).getTime() > Date.now())
      ? rlRow.value
      : null;

    return c.json({ ok: true, scan, queue, lastDrain, lastCronTick, totalUnfollowedEver, dailyCounts, hourlyCounts, rateLimitUntil });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

/** Clears the queue and starts a fresh scan — use when all items are done and you want to re-run. */
route.post("/bluesky/unfollow-campaign/restart", async (c) => {
  try {
    const { startQueueAllScan } = await import("../lib/queue-all-scan");
    const { clearScheduledUnfollowQueue } = await import("../lib/scheduled-unfollow");
    await clearScheduledUnfollowQueue(c.env);
    await startQueueAllScan(c.env);
    return c.json({ ok: true, message: "Queue cleared and fresh scan started." });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

route.post("/bluesky/sync-engagement", async (c) => {
  const publisherDid = c.env.FEEDGEN_PUBLISHER_DID;
  if (!publisherDid) return c.json({ error: "FEEDGEN_PUBLISHER_DID not configured" }, 404);

  let body: { feedId?: number | null; limit?: number } = {};
  try { body = await c.req.json(); } catch { /* no body */ }
  const limit = Math.min(body.limit ?? 100, 200);

  const db = (await import("../db")).createDb(c.env.DB);
  const { indexedPostsTable, feedsTable } = await import("../db/schema");
  const { desc, like, and, inArray } = await import("drizzle-orm");

  try {
    const conditions: ReturnType<typeof like>[] = [];
    if (body.feedId) {
      const [feed] = await db.select().from(feedsTable).where(
        (await import("drizzle-orm")).eq(feedsTable.id, body.feedId)
      ).limit(1);
      if (!feed) return c.json({ error: "Feed not found" }, 404);
      const tag = feed.recordName;
      conditions.push(
        (await import("drizzle-orm")).sql`instr(',' || ${indexedPostsTable.algoTags} || ',', ',' || ${tag} || ',') > 0` as unknown as ReturnType<typeof like>
      );
    }

    const posts = await db
      .select({ id: indexedPostsTable.id, uri: indexedPostsTable.uri })
      .from(indexedPostsTable)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(indexedPostsTable.indexedAt))
      .limit(limit);

    if (posts.length === 0) return c.json({ updated: 0, skipped: 0, errors: 0 });

    const { AtpAgent } = await import("@atproto/api");
    const agent = new AtpAgent({ service: "https://public.api.bsky.app" });
    const BATCH = 25;
    let updated = 0, errors = 0;

    for (let i = 0; i < posts.length; i += BATCH) {
      const batch = posts.slice(i, i + BATCH);
      try {
        const result = await agent.getPosts({ uris: batch.map(p => p.uri) });
        for (const post of result.data.posts) {
          const dbPost = batch.find(p => p.uri === post.uri);
          if (!dbPost) continue;
          await db.update(indexedPostsTable)
            .set({
              likes: post.likeCount ?? 0,
              reposts: post.repostCount ?? 0,
              replies: post.replyCount ?? 0,
              quotes: post.quoteCount ?? 0,
              engagementSyncedAt: new Date().toISOString(),
            })
            .where(inArray(indexedPostsTable.id, [dbPost.id]));
          updated++;
        }
      } catch {
        errors += batch.length;
      }
    }

    return c.json({ updated, skipped: posts.length - updated - errors, errors });
  } catch (err) {
    console.error("sync-engagement failed:", err);
    return c.json({ error: "Sync failed" }, 500);
  }
});

route.get("/bluesky/not-following-back", async (c) => {
  const ctx = await requireTenantAgent(c, "feeds:read");
  if ("error" in ctx) return ctx.error;
  const { agent, actorDid } = ctx;
  if (!actorDid) return c.json({ error: "FEEDGEN_PUBLISHER_DID not configured" }, 404);

  const cursor = c.req.query("cursor") || undefined;
  const pageSize = 100;

  try {
    // Authenticated getFollows: viewer.following = the publisher's follow record URI for each person (needed for unfollow)
    // viewer.followedBy = the follow record URI if they follow the publisher back (used for NFB filter)
    const result = await agent.getFollows({
      actor: actorDid,
      limit: pageSize,
      cursor,
    });

    const nfbUsers = result.data.follows.filter((f) => !f.viewer?.followedBy);
    // getFollows returns ProfileView[] (no counts) — enrich with ProfileViewDetailed via getProfiles
    const details = await batchGetProfileDetails(agent, nfbUsers.map((u) => u.did));
    const notFollowingBack = nfbUsers.map((u) => {
      const d = details.get(u.did);
      return {
        did: u.did,
        handle: u.handle,
        displayName: u.displayName ?? null,
        avatar: u.avatar ?? null,
        description: u.description ?? null,
        followersCount: d?.followersCount ?? 0,
        followsCount: d?.followsCount ?? 0,
        followedAt: null,
        followUri: u.viewer?.following ?? null,
      };
    });

    return c.json({
      users: notFollowingBack,
      cursor: result.data.cursor ?? null,
      hasMore: !!result.data.cursor,
    });
  } catch (err) {
    console.error("not-following-back failed:", err);
    return c.json({ error: "Failed to compute not-following-back list" }, 500);
  }
});

// ── Like & Repost ─────────────────────────────────────────────────────────────

route.post("/bluesky/like", async (c) => {
  const ctx = await requireTenantAgent(c, "posts:write");
  if ("error" in ctx) return ctx.error;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
  const { uri, cid } = body as Record<string, unknown>;
  if (!uri || !cid) return c.json({ error: "uri and cid are required" }, 400);
  try {
    const result = await ctx.agent.like(String(uri), String(cid));
    return c.json({ ok: true, likeUri: result.uri });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

route.delete("/bluesky/like", async (c) => {
  const ctx = await requireTenantAgent(c, "posts:write");
  if ("error" in ctx) return ctx.error;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
  const { likeUri } = body as Record<string, unknown>;
  if (!likeUri) return c.json({ error: "likeUri is required" }, 400);
  try {
    await ctx.agent.deleteLike(String(likeUri));
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

route.post("/bluesky/repost", async (c) => {
  const ctx = await requireTenantAgent(c, "posts:write");
  if ("error" in ctx) return ctx.error;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
  const { uri, cid } = body as Record<string, unknown>;
  if (!uri || !cid) return c.json({ error: "uri and cid are required" }, 400);
  try {
    const result = await ctx.agent.repost(String(uri), String(cid));
    return c.json({ ok: true, repostUri: result.uri });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// ── Server-side scheduled unfollow queue ─────────────────────────────────────

route.post("/bluesky/unfollow-schedule", async (c) => {
  const ctx = await requireTenantAgent(c, "audience:write");
  if ("error" in ctx) return ctx.error;
  let body: unknown;
  try { body = await c.req.json(); } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const { items } = body as Record<string, unknown>;
  if (!Array.isArray(items) || items.length === 0) {
    return c.json({ error: "items must be a non-empty array of {did, followUri?}" }, 400);
  }
  try {
    const result = await enqueueScheduledUnfollowItems(c.env, items as Array<{ did: string; followUri?: string }>);
    return c.json({ ok: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ ok: false, error: message }, 500);
  }
});

route.get("/bluesky/unfollow-schedule/status", async (c) => {
  try {
    const status = await getScheduledUnfollowStatus(c.env);
    return c.json({ ok: true, ...status });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ ok: false, error: message }, 500);
  }
});

route.delete("/bluesky/unfollow-schedule", async (c) => {
  try {
    await clearScheduledUnfollowQueue(c.env);
    return c.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ ok: false, error: message }, 500);
  }
});

route.get("/bluesky/search-users", async (c) => {
  const q = c.req.query("q");
  if (!q || q.length < 2) return c.json({ error: "q must be at least 2 characters" }, 400);

  try {
    const { AtpAgent } = await import("@atproto/api");
    const agent = new AtpAgent({ service: "https://public.api.bsky.app" });
    const result = await agent.searchActors({ q, limit: 20 });

    const BOT_SIGNALS = ["bot", "automated", "feed", "spam", "test", "auto"];
    const users = result.data.actors
      .filter((a) => {
        const text = `${a.handle} ${a.displayName ?? ""} ${a.description ?? ""}`.toLowerCase();
        const hasFollowers = Number(a.followersCount ?? 0) > 5;
        const looksLikeBot = BOT_SIGNALS.some((s) => text.includes(s));
        return hasFollowers && !looksLikeBot;
      })
      .map((a) => ({
        did: a.did,
        handle: a.handle,
        displayName: a.displayName ?? null,
        avatar: a.avatar ?? null,
        description: a.description ?? null,
        followersCount: a.followersCount ?? 0,
        followsCount: a.followsCount ?? 0,
      }));

    return c.json({ users, cursor: result.data.cursor ?? null });
  } catch (err) {
    console.error("Failed to search users:", err);
    return c.json({ error: "Failed to search users" }, 500);
  }
});

// ─── Auto-Follow Stats ────────────────────────────────────────────────────────
route.get("/bluesky/auto-follow/stats", async (c) => {
  try {
    const settings = await getAutoFollowSettings(c.env);

    let queuePending = 0;
    let queueTotal = 0;
    let recentLog: Array<{
      did: string;
      handle: string;
      followers_count: number;
      market: string;
      followed_at: string;
      follow_back_status: string;
    }> = [];

    try {
      const qRow = await c.env.DB.prepare(
        "SELECT COUNT(*) as cnt FROM auto_follow_queue WHERE status = 'pending'",
      ).first<{ cnt: number }>();
      queuePending = Number(qRow?.cnt ?? 0);

      const qtRow = await c.env.DB.prepare(
        "SELECT COUNT(*) as cnt FROM auto_follow_queue",
      ).first<{ cnt: number }>();
      queueTotal = Number(qtRow?.cnt ?? 0);
    } catch {}

    try {
      const logRows = await c.env.DB.prepare(
        "SELECT did, handle, followers_count, market, followed_at, follow_back_status FROM auto_follow_log ORDER BY followed_at DESC LIMIT 20",
      ).all<{
        did: string;
        handle: string;
        followers_count: number;
        market: string;
        followed_at: string;
        follow_back_status: string;
      }>();
      recentLog = logRows.results;
    } catch {}

    return c.json({
      settings,
      queuePending,
      queueTotal,
      recentLog,
      cronSchedule: "every 3 minutes",
    });
  } catch (err) {
    console.error("Failed to fetch auto-follow stats:", err);
    return c.json({ error: "Failed to fetch auto-follow stats" }, 500);
  }
});

// ─── Follow-back Stats (daily aggregates for chart) ──────────────────────────
route.get("/auto-follow/followback-stats", async (c) => {
  try {
    const days = Math.min(60, Math.max(7, parseInt(c.req.query("days") ?? "30", 10) || 30));

    // Totals by status (all time)
    const totalsRows = await c.env.DB.prepare(
      `SELECT follow_back_status, COUNT(*) as cnt FROM auto_follow_log GROUP BY follow_back_status`
    ).all<{ follow_back_status: string; cnt: number }>();
    const totals: Record<string, number> = { pending: 0, followed: 0, unfollowed: 0 };
    for (const r of totalsRows.results) totals[r.follow_back_status] = Number(r.cnt);

    // Daily new follows grouped by date (last N days)
    const dailyRows = await c.env.DB.prepare(
      `SELECT
         date(followed_at) as day,
         COUNT(*) as followed,
         SUM(CASE WHEN follow_back_status = 'followed' THEN 1 ELSE 0 END) as followed_back,
         SUM(CASE WHEN follow_back_status = 'unfollowed' THEN 1 ELSE 0 END) as unfollowed
       FROM auto_follow_log
       WHERE followed_at >= date('now', '-' || ? || ' days')
         AND followers_count != 0
       GROUP BY date(followed_at)
       ORDER BY day ASC`
    ).bind(days).all<{ day: string; followed: number; followed_back: number; unfollowed: number }>();

    const daily = dailyRows.results.map(r => ({
      day: r.day,
      followed: Number(r.followed),
      followedBack: Number(r.followed_back),
      unfollowed: Number(r.unfollowed),
      rate: Number(r.followed) > 0 ? Math.round((Number(r.followed_back) / Number(r.followed)) * 100) : 0,
    }));

    // Per-market breakdown (all time, exclude bulk import entries)
    const marketRows = await c.env.DB.prepare(
      `SELECT
         market,
         COUNT(*) as followed,
         SUM(CASE WHEN follow_back_status = 'followed' THEN 1 ELSE 0 END) as followed_back,
         SUM(CASE WHEN follow_back_status = 'unfollowed' THEN 1 ELSE 0 END) as unfollowed,
         SUM(CASE WHEN follow_back_status = 'pending' THEN 1 ELSE 0 END) as pending
       FROM auto_follow_log
       WHERE market != '' AND market != 'bulk' AND followers_count != 0
       GROUP BY market
       ORDER BY followed DESC`
    ).all<{ market: string; followed: number; followed_back: number; unfollowed: number; pending: number }>();

    const byMarket = marketRows.results.map(r => ({
      market: r.market,
      followed: Number(r.followed),
      followedBack: Number(r.followed_back),
      unfollowed: Number(r.unfollowed),
      pending: Number(r.pending),
      rate: Number(r.followed) > 0 ? Math.round((Number(r.followed_back) / Number(r.followed)) * 100) : null,
    }));

    return c.json({ ok: true, totals, daily, byMarket });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// ─── Follow Queue Status ──────────────────────────────────────────────────────
route.get("/auto-follow/queue-status", async (c) => {
  try {
    const { getFollowQueueStatus } = await import("../lib/scheduled-follow");
    const status = await getFollowQueueStatus(c.env);
    return c.json({ ok: true, ...status });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ ok: false, error: message, pending: 0, done: 0, failed: 0, total: 0, estimatedMinutesLeft: 0 }, 500);
  }
});

route.post("/auto-follow/queue-clear", async (c) => {
  try {
    const { clearFollowQueue } = await import("../lib/scheduled-follow");
    await clearFollowQueue(c.env);
    return c.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ ok: false, error: message }, 500);
  }
});

// Legacy /bluesky/auto-follow aliases for older UI & API clients
route.get("/bluesky/auto-follow/queue-status", async (c) => {
  try {
    const { getFollowQueueStatus } = await import("../lib/scheduled-follow");
    const status = await getFollowQueueStatus(c.env);
    return c.json({ ok: true, ...status });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ ok: false, error: message, pending: 0, done: 0, failed: 0, total: 0, estimatedMinutesLeft: 0 }, 500);
  }
});

route.post("/bluesky/auto-follow/queue-clear", async (c) => {
  try {
    const { clearFollowQueue } = await import("../lib/scheduled-follow");
    await clearFollowQueue(c.env);
    return c.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ ok: false, error: message }, 500);
  }
});

route.get("/bluesky/search-actors", async (c) => {
  const q = (c.req.query("q") ?? "").trim();
  if (!q) return c.json({ users: [], cursor: null });
  const limit = Math.min(parseInt(c.req.query("limit") || "20", 10), 25);
  const cursor = c.req.query("cursor");

  try {
    const agent = getPublicAgent();
    const result = await agent.searchActors({ q, limit, cursor });
    return c.json({
      users: result.data.actors.map((a) => ({
        did: a.did,
        handle: a.handle,
        displayName: a.displayName ?? null,
        avatar: a.avatar ?? null,
        description: a.description ?? null,
        followersCount: a.followersCount ?? 0,
        followsCount: a.followsCount ?? 0,
        postsCount: a.postsCount ?? 0,
        followedAt: null,
      })),
      cursor: result.data.cursor ?? null,
    });
  } catch (err) {
    console.error("[search-actors]", err);
    return c.json({ error: "Search failed" }, 500);
  }
});

// ─── Starter Packs & Lists (ATProto V2 Discovery + Publishing) ───────────────
route.get("/bluesky/starter-packs", async (c) => {
  const actor = (c.req.query("actor") ?? c.env.BLUESKY_HANDLE ?? "").trim().replace(/^@/, "");
  if (!actor) return c.json({ starterPacks: [], cursor: null });
  const limit = Math.min(parseInt(c.req.query("limit") || "25", 10) || 25, 50);
  const cursor = c.req.query("cursor") || undefined;

  try {
    const agent = getPublicAgent();
    const res = await agent.app.bsky.graph.getActorStarterPacks({ actor, limit, cursor });
    const starterPacks = res.data.starterPacks.map((sp) => {
      const rec = sp.record as { name?: string; description?: string; list?: string; createdAt?: string } | undefined;
      return {
        uri: sp.uri,
        cid: sp.cid,
        name: rec?.name ?? sp.uri.split("/").pop() ?? "Starter Pack",
        description: rec?.description ?? null,
        listUri: rec?.list ?? null,
        creator: {
          did: sp.creator.did,
          handle: sp.creator.handle,
          displayName: sp.creator.displayName ?? null,
          avatar: sp.creator.avatar ?? null,
        },
        listItemCount: sp.listItemCount ?? 0,
        joinedWeekCount: sp.joinedWeekCount ?? 0,
        joinedAllTimeCount: sp.joinedAllTimeCount ?? 0,
        indexedAt: sp.indexedAt,
      };
    });
    return c.json({ starterPacks, cursor: res.data.cursor ?? null });
  } catch (err) {
    console.error("[starter-packs]", err);
    return c.json({ error: "Failed to fetch starter packs", message: err instanceof Error ? err.message : String(err) }, 500);
  }
});

route.get("/bluesky/starter-pack-preview", async (c) => {
  const uri = (c.req.query("uri") ?? "").trim();
  if (!uri.startsWith("at://")) {
    return c.json({ error: "Valid at:// starter pack or list URI is required" }, 400);
  }

  try {
    const agent = getPublicAgent();
    let listUri = uri;
    let packName = "Bluesky List";
    let packDescription: string | null = null;

    if (uri.includes("/app.bsky.graph.starterpack/")) {
      const spRes = await agent.app.bsky.graph.getStarterPack({ starterPack: uri });
      const sp = spRes.data.starterPack;
      const rec = sp.record as { name?: string; description?: string } | undefined;
      packName = rec?.name ?? packName;
      packDescription = rec?.description ?? null;
      if (sp.list?.uri) {
        listUri = sp.list.uri;
      }
    }

    const members: Array<{
      did: string;
      handle: string;
      displayName: string | null;
      avatar: string | null;
      description: string | null;
    }> = [];
    let cursor: string | undefined;

    for (let page = 0; page < 3; page++) {
      const listRes = await agent.app.bsky.graph.getList({ list: listUri, limit: 100, cursor });
      if (page === 0) {
        packName = packName === "Bluesky List" ? listRes.data.list.name : packName;
        packDescription = packDescription ?? listRes.data.list.description ?? null;
      }
      for (const item of listRes.data.items) {
        members.push({
          did: item.subject.did,
          handle: item.subject.handle,
          displayName: item.subject.displayName ?? null,
          avatar: item.subject.avatar ?? null,
          description: item.subject.description ?? null,
        });
      }
      if (!listRes.data.cursor) break;
      cursor = listRes.data.cursor;
    }

    return c.json({
      uri,
      listUri,
      name: packName,
      description: packDescription,
      memberCount: members.length,
      members,
    });
  } catch (err) {
    console.error("[starter-pack-preview]", err);
    return c.json({ error: "Failed to preview starter pack", message: err instanceof Error ? err.message : String(err) }, 500);
  }
});

route.post("/bluesky/starter-packs", async (c) => {
  const ctx = await requireTenantAgent(c, "audience:write");
  if ("error" in ctx) return ctx.error;
  const { agent, actorDid } = ctx;

  let body: { name?: string; description?: string; memberDids?: string[]; feedUris?: string[] } = {};
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const name = body.name?.trim();
  const memberDids = Array.isArray(body.memberDids)
    ? [...new Set(body.memberDids.map((d) => d.trim()).filter((d) => d.startsWith("did:")))].slice(0, 50)
    : [];

  if (!name) return c.json({ error: "name is required" }, 400);
  if (memberDids.length === 0) return c.json({ error: "At least one valid member DID is required" }, 400);

  try {
    const repoDid = actorDid;
    const nowIso = new Date().toISOString();

    const listRes = await agent.com.atproto.repo.createRecord({
      repo: repoDid,
      collection: "app.bsky.graph.list",
      record: {
        $type: "app.bsky.graph.list",
        purpose: "app.bsky.graph.defs#referencelist",
        name,
        description: body.description?.trim() || undefined,
        createdAt: nowIso,
      },
    });

    // Add members in batches of 25 via applyWrites
    for (let i = 0; i < memberDids.length; i += 25) {
      const chunk = memberDids.slice(i, i + 25);
      await agent.com.atproto.repo.applyWrites({
        repo: repoDid,
        writes: chunk.map((did) => ({
          $type: "com.atproto.repo.applyWrites#create",
          collection: "app.bsky.graph.listitem",
          value: {
            $type: "app.bsky.graph.listitem",
            subject: did,
            list: listRes.data.uri,
            createdAt: nowIso,
          },
        })),
      });
    }

    const feeds = Array.isArray(body.feedUris)
      ? body.feedUris.filter((u) => u.startsWith("at://")).slice(0, 3).map((uri) => ({ uri }))
      : undefined;

    const spRes = await agent.com.atproto.repo.createRecord({
      repo: repoDid,
      collection: "app.bsky.graph.starterpack",
      record: {
        $type: "app.bsky.graph.starterpack",
        name,
        description: body.description?.trim() || undefined,
        list: listRes.data.uri,
        feeds: feeds && feeds.length > 0 ? feeds : undefined,
        createdAt: nowIso,
      },
    });

    return c.json(
      {
        ok: true,
        uri: spRes.data.uri,
        cid: spRes.data.cid,
        listUri: listRes.data.uri,
        memberCount: memberDids.length,
      },
      201,
    );
  } catch (err) {
    console.error("[create-starter-pack]", err);
    return c.json({ error: "Failed to create starter pack", message: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// ─── VIP / Never-Unfollow Whitelist ───────────────────────────────────────────
route.get("/audience/whitelist", async (c) => {
  const auth = getAuthContext(c);
  try {
    const rows = await c.env.DB.prepare(
      `SELECT id, did, handle, reason, created_at FROM auto_unfollow_whitelist WHERE tenant_id = ? ORDER BY created_at DESC`,
    )
      .bind(auth.tenantId)
      .all<{ id: number; did: string; handle: string; reason: string; created_at: string }>();
    return c.json({ ok: true, items: rows.results ?? [] });
  } catch {
    return c.json({ ok: true, items: [] });
  }
});

route.post("/audience/whitelist", async (c) => {
  const auth = getAuthContext(c);
  if (!hasScope(auth, "audience:write")) {
    return c.json({ error: "Forbidden", message: "audience:write scope required" }, 403);
  }
  let body: { actor?: string; did?: string; handle?: string; reason?: string } = {};
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  let did = body.did?.trim() || "";
  let handle = body.handle?.trim().replace(/^@/, "") || "";
  const actor = (body.actor ?? "").trim().replace(/^@/, "");
  if (!did && actor) {
    if (actor.startsWith("did:")) {
      did = actor;
    } else {
      handle = actor;
      try {
        const res = await getPublicAgent().resolveHandle({ handle: actor });
        did = res.data.did;
      } catch {
        return c.json({ error: `Could not resolve Bluesky handle "@${actor}"` }, 404);
      }
    }
  }
  if (!did.startsWith("did:")) {
    return c.json({ error: "Valid Bluesky handle or did:plc:... required" }, 400);
  }

  await c.env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS auto_unfollow_whitelist (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL DEFAULT 'default',
      did TEXT NOT NULL,
      handle TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT 'vip',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(tenant_id, did)
    )`,
  ).run().catch(() => {});

  await c.env.DB.prepare(
    `INSERT INTO auto_unfollow_whitelist (tenant_id, did, handle, reason)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(tenant_id, did) DO UPDATE SET handle = excluded.handle, reason = excluded.reason`,
  )
    .bind(auth.tenantId, did, handle || did, (body.reason ?? "vip").slice(0, 80))
    .run();

  return c.json({ ok: true, did, handle: handle || did }, 201);
});

route.delete("/audience/whitelist/:did", async (c) => {
  const auth = getAuthContext(c);
  if (!hasScope(auth, "audience:write")) {
    return c.json({ error: "Forbidden", message: "audience:write scope required" }, 403);
  }
  const did = decodeURIComponent(c.req.param("did"));
  await c.env.DB.prepare("DELETE FROM auto_unfollow_whitelist WHERE tenant_id = ? AND did = ?")
    .bind(auth.tenantId, did)
    .run()
    .catch(() => {});
  return c.json({ ok: true });
});

// ─── Feed Author Miner — Harvest active top authors from custom feeds ─────────
route.post("/audience/mine-feed-authors", async (c) => {
  const auth = getAuthContext(c);
  if (!hasScope(auth, "audience:write")) {
    return c.json({ error: "Forbidden", message: "audience:write scope required" }, 403);
  }
  let body: { feedId?: number; queueToFollow?: boolean; limit?: number } = {};
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const feedId = Number(body.feedId);
  if (!Number.isFinite(feedId) || feedId <= 0) {
    return c.json({ error: "Valid feedId is required" }, 400);
  }
  const limit = Math.min(Math.max(Number(body.limit ?? 20), 1), 25);

  const feedRow = await c.env.DB.prepare("SELECT record_name FROM feeds WHERE id = ?")
    .bind(feedId)
    .first<{ record_name: string }>();
  if (!feedRow) return c.json({ error: "Feed not found" }, 404);

  const since7d = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const authorsRes = await c.env.DB.prepare(
    `SELECT p.author AS did, COUNT(*) AS post_count, SUM(p.likes + p.reposts) AS eng, COALESCE(MAX(a.score), 0) AS score
     FROM post_tags pt
     JOIN indexed_posts p ON p.uri = pt.uri
     LEFT JOIN author_scores a ON a.did = p.author
     WHERE pt.tag = ? AND pt.indexed_at >= ?
     GROUP BY p.author
     ORDER BY eng DESC, score DESC, post_count DESC
     LIMIT ?`,
  )
    .bind(feedRow.record_name, since7d, limit)
    .all<{ did: string; post_count: number; eng: number; score: number }>();

  const candidateDids = (authorsRes.results ?? [])
    .map((r) => r.did)
    .filter((d) => d.startsWith("did:"));

  if (candidateDids.length === 0) {
    return c.json({ ok: true, authors: [], enqueued: 0, skipped: 0 });
  }

  const agent = await getAgentForTenant(c.env, auth.tenantId);
  const profRes = await agent.getProfiles({ actors: candidateDids });
  const statMap = new Map((authorsRes.results ?? []).map((r) => [r.did, r]));

  const authors = profRes.data.profiles
    .filter((p) => p.did !== agent.session?.did && !p.viewer?.following)
    .map((p) => {
      const s = statMap.get(p.did);
      return {
        did: p.did,
        handle: p.handle,
        displayName: p.displayName ?? null,
        avatar: p.avatar ?? null,
        followersCount: p.followersCount ?? 0,
        followsCount: p.followsCount ?? 0,
        feedPosts7d: s?.post_count ?? 0,
        feedEngagement7d: s?.eng ?? 0,
        authorScore: s?.score ?? 0,
      };
    });

  let enqueued = 0;
  let skipped = 0;
  if (body.queueToFollow && authors.length > 0) {
    const qRes = await enqueueFollowItems(
      c.env,
      authors.map((a) => ({
        did: a.did,
        handle: a.handle,
        followersCount: a.followersCount,
        market: `feed:${feedRow.record_name}`,
      })),
    );
    enqueued = qRes.enqueued;
    skipped = qRes.skipped;
  }

  return c.json({ ok: true, feedRecordName: feedRow.record_name, authors, enqueued, skipped });
});

// ─── Starter Pack Overlap / Diff Explorer ─────────────────────────────────────
route.get("/bluesky/starter-pack-overlap", async (c) => {
  const uriA = (c.req.query("uriA") ?? "").trim();
  const uriB = (c.req.query("uriB") ?? "").trim();
  if (!uriA.startsWith("at://") || !uriB.startsWith("at://")) {
    return c.json({ error: "Both uriA and uriB at:// URIs are required" }, 400);
  }

  const agent = getPublicAgent();
  const resolveMembers = async (uri: string) => {
    let listUri = uri;
    if (uri.includes("/app.bsky.graph.starterpack/")) {
      const sp = await agent.app.bsky.graph.getStarterPack({ starterPack: uri });
      listUri = sp.data.starterPack.list?.uri ?? uri;
    }
    const listRes = await agent.app.bsky.graph.getList({ list: listUri, limit: 100 });
    return {
      name: listRes.data.list.name,
      members: listRes.data.items.map((i) => ({
        did: i.subject.did,
        handle: i.subject.handle,
        displayName: i.subject.displayName ?? null,
        avatar: i.subject.avatar ?? null,
      })),
    };
  };

  try {
    const [a, b] = await Promise.all([resolveMembers(uriA), resolveMembers(uriB)]);
    const mapA = new Map(a.members.map((m) => [m.did, m]));
    const mapB = new Map(b.members.map((m) => [m.did, m]));

    const shared = a.members.filter((m) => mapB.has(m.did));
    const onlyInA = a.members.filter((m) => !mapB.has(m.did));
    const onlyInB = b.members.filter((m) => !mapA.has(m.did));

    return c.json({
      ok: true,
      packA: { name: a.name, count: a.members.length },
      packB: { name: b.name, count: b.members.length },
      shared,
      onlyInA,
      onlyInB,
    });
  } catch (err) {
    return c.json(
      { error: "Overlap check failed", message: err instanceof Error ? err.message : String(err) },
      500,
    );
  }
});

export default route;
