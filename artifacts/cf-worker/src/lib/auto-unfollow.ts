import type { Env } from "../index";
import { enqueueScheduledUnfollowItems } from "./scheduled-unfollow";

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

export async function getAutoUnfollowSettings(env: Env): Promise<{
  enabled: boolean;
  intervalDays: number;
  cap: number;
  minFollowersToKeep: number;
  lastRun: string | null;
  scanInProgress: boolean;
  scanPagesDone: number;
}> {
  const keys = [
    "auto_unfollow_enabled",
    "auto_unfollow_interval_days",
    "auto_unfollow_cap",
    "auto_unfollow_last_run",
    "auto_unfollow_min_followers_to_keep",
    "auto_unfollow_scan_cursor",
    "auto_unfollow_scan_pages_done",
  ];
  const rows = await env.DB.prepare(
    `SELECT key, value FROM cron_settings WHERE key IN (${keys.map(() => "?").join(",")})`,
  ).bind(...keys).all<{ key: string; value: string }>();
  const values = new Map((rows.results ?? []).map((row) => [row.key, row.value]));
  const enabled = values.get("auto_unfollow_enabled") ?? "0";
  const intervalDays = values.get("auto_unfollow_interval_days") ?? "7";
  const cap = values.get("auto_unfollow_cap") ?? "0";
  const lastRun = values.get("auto_unfollow_last_run") ?? "";
  const minFollowers = values.get("auto_unfollow_min_followers_to_keep") ?? "0";
  const scanCursor = values.get("auto_unfollow_scan_cursor") ?? "";
  const scanPagesDone = values.get("auto_unfollow_scan_pages_done") ?? "0";

  return {
    enabled: enabled === "1",
    intervalDays: Math.max(1, parseInt(intervalDays, 10) || 7),
    cap: Math.max(0, parseInt(cap, 10) || 0),
    minFollowersToKeep: Math.max(0, parseInt(minFollowers, 10) || 0),
    lastRun: lastRun || null,
    scanInProgress: scanCursor !== "",
    scanPagesDone: parseInt(scanPagesDone, 10) || 0,
  };
}

export async function saveAutoUnfollowSettings(
  env: Env,
  settings: { enabled: boolean; intervalDays: number; cap: number; minFollowersToKeep?: number },
): Promise<void> {
  await Promise.all([
    setSetting(env, "auto_unfollow_enabled", settings.enabled ? "1" : "0"),
    setSetting(env, "auto_unfollow_interval_days", String(settings.intervalDays)),
    setSetting(env, "auto_unfollow_cap", String(settings.cap)),
    setSetting(
      env,
      "auto_unfollow_min_followers_to_keep",
      String(settings.minFollowersToKeep ?? 0),
    ),
  ]);
}

const SCAN_PAGE_SIZE = 100;
const MAX_PAGES_PER_TICK = 8; // No getFollowers loop anymore, so 8 following pages = 8 subrequests

export async function runAutoUnfollow(env: Env, options?: { force?: boolean }): Promise<void> {
  if (!env.BLUESKY_HANDLE || !env.BLUESKY_APP_PASSWORD || !env.FEEDGEN_PUBLISHER_DID) {
    console.log("[auto-unfollow] Missing credentials — skipping.");
    return;
  }

  const settings = await getAutoUnfollowSettings(env);
  if (!settings.enabled && !options?.force) return;

  const scanCursor = await getSetting(env, "auto_unfollow_scan_cursor", "");
  const scanInProgress = scanCursor !== "";

  if (!options?.force && !scanInProgress && settings.lastRun) {
    const lastRunMs = new Date(settings.lastRun).getTime();
    const intervalMs = settings.intervalDays * 24 * 60 * 60 * 1000;
    if (Date.now() - lastRunMs < intervalMs) {
      console.log(
        `[auto-unfollow] Not due yet. Next run after ${new Date(lastRunMs + intervalMs).toISOString()}`,
      );
      return;
    }
  }

  console.log(
    `[auto-unfollow] ${scanInProgress ? "Resuming" : "Starting"} exact viewer.followedBy scan — cap=${settings.cap || "unlimited"}, minFollowers=${settings.minFollowersToKeep}, cursor=${scanCursor || "start"}`,
  );

  try {
    const { getAuthenticatedAgent } = await import("./bsky-session");
    const agent = await getAuthenticatedAgent(env);

    // Load VIP whitelist DIDs so protected accounts are NEVER unfollowed
    const whitelistSet = new Set<string>();
    try {
      const wl = await env.DB.prepare("SELECT did FROM auto_unfollow_whitelist").all<{ did: string }>();
      for (const r of wl.results ?? []) whitelistSet.add(r.did);
    } catch {
      // Whitelist table may not exist pre-migration
    }

    // Fetch up to MAX_PAGES_PER_TICK pages of following directly — `viewer.followedBy`
    // tells us accurately at ANY follower scale (>50k+) whether each account follows back,
    // avoiding both false positives past 1,000 followers and 10+ wasted getFollowers calls.
    const candidates: Array<{ did: string; handle: string; followUri: string }> = [];
    let followCursor: string | undefined = scanCursor || undefined;
    let pagesFetched = 0;
    let totalChecked = 0;

    do {
      const result = await agent.getFollows({
        actor: env.FEEDGEN_PUBLISHER_DID,
        limit: SCAN_PAGE_SIZE,
        cursor: followCursor,
      });
      for (const f of result.data.follows) {
        totalChecked++;
        const followUri = f.viewer?.following;
        const followsBack = Boolean(f.viewer?.followedBy);
        if (followUri && !followsBack && !whitelistSet.has(f.did)) {
          candidates.push({ did: f.did, handle: f.handle, followUri });
        }
      }
      followCursor = result.data.cursor;
      pagesFetched++;
    } while (followCursor && pagesFetched < MAX_PAGES_PER_TICK);

    let filtered = candidates;

    // Batch-enrich follower counts via getProfiles (chunks of 25) when minFollowersToKeep > 0
    if (settings.minFollowersToKeep > 0 && filtered.length > 0) {
      const followerCounts = new Map<string, number>();
      for (let i = 0; i < filtered.length; i += 25) {
        const chunk = filtered.slice(i, i + 25).map((c) => c.did);
        try {
          const profRes = await agent.getProfiles({ actors: chunk });
          for (const p of profRes.data.profiles) {
            followerCounts.set(p.did, p.followersCount ?? 0);
          }
        } catch {
          // Non-fatal
        }
      }
      filtered = filtered.filter(
        (c) => (followerCounts.get(c.did) ?? 0) < settings.minFollowersToKeep,
      );
    }

    const toQueue = !scanInProgress && settings.cap > 0 ? filtered.slice(0, settings.cap) : filtered;
    const prevPagesDone = parseInt(await getSetting(env, "auto_unfollow_scan_pages_done", "0"), 10) || 0;
    const totalPagesDone = prevPagesDone + pagesFetched;

    const { enqueued, skipped } = await enqueueScheduledUnfollowItems(
      env,
      toQueue.map((f) => ({ did: f.did, followUri: f.followUri })),
    );

    console.log(
      `[auto-unfollow] Batch: ${totalChecked} following checked, ${filtered.length} non-followers, ${enqueued} enqueued (${skipped} skipped). Pages done: ${totalPagesDone}`,
    );

    if (followCursor) {
      await setSetting(env, "auto_unfollow_scan_cursor", followCursor);
      await setSetting(env, "auto_unfollow_scan_pages_done", String(totalPagesDone));
    } else {
      await setSetting(env, "auto_unfollow_scan_cursor", "");
      await setSetting(env, "auto_unfollow_scan_pages_done", "0");
      await setSetting(env, "auto_unfollow_last_run", new Date().toISOString());
    }
  } catch (err) {
    console.error("[auto-unfollow] Fatal error:", err);
    await setSetting(env, "auto_unfollow_scan_cursor", "").catch(() => {});
    await setSetting(env, "auto_unfollow_scan_pages_done", "0").catch(() => {});
  }
}
