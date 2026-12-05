import type { Env } from "../index";
import { enqueueFollowItems, ensureFollowQueueTable } from "./scheduled-follow";

const MARKET_KEYWORDS: Record<string, string[]> = {
  usa: ["news", "tech startup", "marketing", "entrepreneur", "business", "software", "AI", "product manager", "venture capital", "SaaS", "developer", "engineer", "design", "podcast", "creator"],
  europe: ["startup europe", "tech berlin", "london business", "paris tech", "amsterdam", "fintech", "deeptech", "european tech", "berlin startup", "stockholm tech"],
  uk: ["London", "UK business", "British", "Manchester", "Edinburgh", "fintech UK", "UK tech", "Bristol", "Leeds"],
  canada: ["Canada", "Toronto", "Vancouver", "Ottawa", "Canadian startup", "Montreal", "Calgary", "Waterloo", "Canadian tech"],
  australia: ["Australia", "Sydney", "Melbourne", "Brisbane", "Aussie", "NZ tech", "Auckland", "Australian startup"],
  latam: ["Brasil", "Mexico", "Argentina", "Colombia", "Latin America", "Chile tech", "São Paulo", "Buenos Aires"],
  asia: ["Singapore", "Tokyo", "Seoul", "Mumbai", "Asia tech", "Hong Kong", "Bangalore", "Taipei", "India startup"],
  tech: ["programming", "typescript", "rust", "cloudflare", "bluesky", "atproto", "open source", "react", "devops", "cloud"],
  ai: ["machine learning", "llm", "mcp", "ai agent", "open weights", "inference", "deep learning", "rag"],
  global: ["buildinpublic", "indie hacker", "founder", "open source", "newsletter", "research"],
};

const DISCOVER_PER_TICK = 40;

async function getSetting(env: Env, key: string, fallback: string): Promise<string> {
  const row = await env.DB.prepare("SELECT value FROM cron_settings WHERE key = ?")
    .bind(key)
    .first<{ value: string }>();
  return row?.value ?? fallback;
}

async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO cron_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
  )
    .bind(key, value)
    .run();
}

export async function getAutoFollowSettings(env: Env): Promise<{
  enabled: boolean;
  cap: number;
  markets: string[];
  customKeywords: string[];
  minFollowers: number;
  maxFollowers: number;
  minPosts: number;
  minFollowRatio: number;
  followbackDays: number;
  totalFollowed: number;
  targetFollowCount: number;
}> {
  const [
    enabled,
    cap,
    markets,
    customKeywords,
    minFollowers,
    maxFollowers,
    minPosts,
    minFollowRatio,
    followbackDays,
    targetFollowCount,
  ] = await Promise.all([
    getSetting(env, "auto_follow_enabled", "0"),
    getSetting(env, "auto_follow_cap", "0"),
    getSetting(env, "auto_follow_markets", '["usa","tech","ai"]'),
    getSetting(env, "auto_follow_custom_keywords", "[]"),
    getSetting(env, "auto_follow_min_followers", "100"),
    getSetting(env, "auto_follow_max_followers", "50000"),
    getSetting(env, "auto_follow_min_posts", "5"),
    getSetting(env, "auto_follow_min_ratio", "0.15"),
    getSetting(env, "auto_follow_followback_days", "7"),
    getSetting(env, "auto_follow_target_count", "0"),
  ]);

  let parsedMarkets: string[] = ["usa", "tech", "ai"];
  try {
    parsedMarkets = JSON.parse(markets);
  } catch {}

  let parsedCustomKeywords: string[] = [];
  try {
    const k = JSON.parse(customKeywords);
    if (Array.isArray(k)) parsedCustomKeywords = k.map((s) => String(s).trim()).filter(Boolean);
  } catch {}

  let totalFollowed = 0;
  try {
    const row = await env.DB.prepare("SELECT COUNT(*) as cnt FROM auto_follow_log").first<{ cnt: number }>();
    totalFollowed = Number(row?.cnt ?? 0);
  } catch {}

  return {
    enabled: enabled === "1",
    cap: Math.max(0, parseInt(cap, 10) || 0),
    markets: parsedMarkets,
    customKeywords: parsedCustomKeywords,
    minFollowers: Math.max(0, parseInt(minFollowers, 10) || 100),
    maxFollowers: Math.max(0, parseInt(maxFollowers, 10) || 50_000),
    minPosts: Math.max(0, parseInt(minPosts, 10) || 5),
    minFollowRatio: Math.max(0, Math.min(5, parseFloat(minFollowRatio) || 0.15)),
    followbackDays: Math.max(1, parseInt(followbackDays, 10) || 7),
    totalFollowed,
    targetFollowCount: Math.max(0, parseInt(targetFollowCount, 10) || 0),
  };
}

export async function saveAutoFollowSettings(
  env: Env,
  settings: {
    enabled?: boolean;
    cap?: number;
    markets?: string[];
    customKeywords?: string[];
    minFollowers?: number;
    maxFollowers?: number;
    minPosts?: number;
    minFollowRatio?: number;
    followbackDays?: number;
    targetFollowCount?: number;
  },
): Promise<void> {
  const writes: Promise<void>[] = [];
  if (settings.enabled !== undefined) writes.push(setSetting(env, "auto_follow_enabled", settings.enabled ? "1" : "0"));
  if (settings.cap !== undefined) writes.push(setSetting(env, "auto_follow_cap", String(settings.cap)));
  if (settings.markets !== undefined) writes.push(setSetting(env, "auto_follow_markets", JSON.stringify(settings.markets)));
  if (settings.customKeywords !== undefined) {
    const clean = [...new Set(settings.customKeywords.map((s) => String(s).trim()).filter(Boolean))].slice(0, 30);
    writes.push(setSetting(env, "auto_follow_custom_keywords", JSON.stringify(clean)));
  }
  if (settings.minFollowers !== undefined) writes.push(setSetting(env, "auto_follow_min_followers", String(settings.minFollowers)));
  if (settings.maxFollowers !== undefined) writes.push(setSetting(env, "auto_follow_max_followers", String(settings.maxFollowers)));
  if (settings.minPosts !== undefined) writes.push(setSetting(env, "auto_follow_min_posts", String(settings.minPosts)));
  if (settings.minFollowRatio !== undefined) writes.push(setSetting(env, "auto_follow_min_ratio", String(settings.minFollowRatio)));
  if (settings.followbackDays !== undefined) writes.push(setSetting(env, "auto_follow_followback_days", String(settings.followbackDays)));
  if (settings.targetFollowCount !== undefined) writes.push(setSetting(env, "auto_follow_target_count", String(settings.targetFollowCount)));
  await Promise.all(writes);
}

export async function runAutoFollow(env: Env, options?: { force?: boolean }): Promise<void> {
  if (!env.BLUESKY_HANDLE || !env.BLUESKY_APP_PASSWORD || !env.FEEDGEN_PUBLISHER_DID) return;

  const settings = await getAutoFollowSettings(env);
  if (!settings.enabled && !options?.force) {
    console.log("[auto-follow] Disabled via settings — skipping discovery");
    return;
  }

  if (settings.cap > 0 && settings.totalFollowed >= settings.cap) {
    console.log(`[auto-follow] Cap reached (${settings.totalFollowed}/${settings.cap}) — paused`);
    return;
  }

  const { getAuthenticatedAgent } = await import("./bsky-session");
  const agent = await getAuthenticatedAgent(env);

  if (settings.targetFollowCount > 0) {
    try {
      const profileRes = await agent.getProfile({ actor: env.BLUESKY_HANDLE });
      const currentFollowing = profileRes.data.followsCount ?? 0;
      if (currentFollowing >= settings.targetFollowCount) {
        console.log(`[auto-follow] Target reached (${currentFollowing}/${settings.targetFollowCount})`);
        return;
      }
    } catch {
      // Non-fatal
    }
  }

  await ensureFollowQueueTable(env);

  const alreadyLogged = new Set<string>();
  try {
    const [logRows, qRows] = await Promise.all([
      env.DB.prepare("SELECT did FROM auto_follow_log WHERE follow_back_status IN ('pending','followed')").all<{ did: string }>(),
      env.DB.prepare("SELECT did FROM auto_follow_queue WHERE status IN ('pending','processing','done')").all<{ did: string }>(),
    ]);
    for (const r of logRows.results) alreadyLogged.add(r.did);
    for (const r of qRows.results) alreadyLogged.add(r.did);
  } catch {}

  // Respect user-selected markets + merge custom niche keywords
  const activeMarkets =
    settings.markets.length > 0
      ? settings.markets.map((m) => m.toLowerCase()).filter((m) => m in MARKET_KEYWORDS)
      : Object.keys(MARKET_KEYWORDS);

  const keywordPool: Array<{ keyword: string; market: string }> = [];
  for (const kw of settings.customKeywords) {
    keywordPool.push({ keyword: kw, market: "custom" });
  }
  for (const m of activeMarkets) {
    for (const kw of MARKET_KEYWORDS[m] ?? []) {
      keywordPool.push({ keyword: kw, market: m });
    }
  }

  const shuffled = [...keywordPool].sort(() => Math.random() - 0.5);
  const keywordsToTry = shuffled.slice(0, 6);

  const candidates: Array<{ did: string; handle: string; followersCount: number; market: string }> = [];
  const seenDids = new Set<string>();

  for (const { keyword, market } of keywordsToTry) {
    if (candidates.length >= DISCOVER_PER_TICK) break;
    try {
      const result = await agent.app.bsky.feed.searchPosts({ q: keyword, limit: 80, sort: "latest" });
      for (const post of result.data.posts) {
        if (candidates.length >= DISCOVER_PER_TICK) break;
        const author = post.author;
        if (seenDids.has(author.did) || alreadyLogged.has(author.did)) continue;
        if (author.did === env.FEEDGEN_PUBLISHER_DID) continue;
        if (author.viewer?.following) continue; // Already following!

        seenDids.add(author.did);
        candidates.push({ did: author.did, handle: author.handle, followersCount: -1, market });
      }
    } catch (err) {
      console.warn(`[auto-follow] Search failed "${keyword}":`, err instanceof Error ? err.message : String(err));
    }
  }

  const { enqueued } = await enqueueFollowItems(env, candidates);
  console.log(
    `[auto-follow] Searched ${keywordsToTry.length} terms (${activeMarkets.join(",")}) -> found ${candidates.length}, enqueued ${enqueued}`,
  );
}
