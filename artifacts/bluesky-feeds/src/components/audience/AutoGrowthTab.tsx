import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useAddAudienceWhitelist,
  useListAudienceWhitelist,
  useListFeeds,
  useMineFeedAuthors,
  useRemoveAudienceWhitelist,
  type MinedAuthor,
} from "@workspace/api-client-react";
import { toast } from "sonner";
import {
  Loader2,
  Pickaxe,
  Play,
  RefreshCw,
  Search,
  Settings2,
  Shield,
  Trash2,
  UserPlus,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { apiJson } from "@/lib/auth";
import { formatCompact, timeAgo } from "@/lib/format";
import { cn } from "@/lib/utils";

interface AutoFollowSettings {
  enabled: boolean;
  cap: number;
  markets: string[];
  customKeywords?: string[];
  minFollowers: number;
  maxFollowers: number;
  minPosts: number;
  minFollowRatio?: number;
  followbackDays: number;
  totalFollowed: number;
  targetFollowCount: number;
}

interface AutoUnfollowSettings {
  enabled: boolean;
  intervalDays: number;
  cap: number;
  minFollowersToKeep: number;
  lastRun: string | null;
}

const MARKET_OPTIONS = ["usa", "europe", "uk", "canada", "latam", "apac", "tech", "ai"];

export default function AutoGrowthTab() {
  const queryClient = useQueryClient();

  const { data: followRes } = useQuery({
    queryKey: ["/api/follow-settings"],
    queryFn: () => apiJson<{ ok: boolean; settings: AutoFollowSettings }>("/api/follow-settings"),
  });

  const { data: unfollowRes } = useQuery({
    queryKey: ["/api/cron-settings"],
    queryFn: () => apiJson<{ ok: boolean; settings: AutoUnfollowSettings }>("/api/cron-settings"),
  });

  const { data: queueStatus, refetch: refetchQueue } = useQuery({
    queryKey: ["/api/auto-follow/queue-status"],
    queryFn: () =>
      apiJson<{
        pending: number;
        done: number;
        failed: number;
        total: number;
        estimatedMinutesLeft: number;
      }>("/api/auto-follow/queue-status"),
  });

  const { data: followbackStats } = useQuery({
    queryKey: ["/api/auto-follow/followback-stats"],
    queryFn: () =>
      apiJson<{
        totals: { total: number; followedBack: number; pending: number; unfollowed: number };
        byMarket: Array<{
          market: string;
          followed: number;
          followedBack: number;
          rate: number | null;
        }>;
      }>("/api/auto-follow/followback-stats"),
  });

  const [followForm, setFollowForm] = useState<AutoFollowSettings | null>(null);
  const [unfollowForm, setUnfollowForm] = useState<AutoUnfollowSettings | null>(null);
  const [savingFollow, setSavingFollow] = useState(false);
  const [savingUnfollow, setSavingUnfollow] = useState(false);

  // Niche actor search
  const [actorSearch, setActorSearch] = useState("");
  const [searchResults, setSearchResults] = useState<
    Array<{ did: string; handle: string; displayName: string | null; avatar: string | null; followersCount: number }>
  >([]);
  const [searchingActors, setSearchingActors] = useState(false);

  // V3 VIP Whitelist & Feed Author Miner
  const { data: feeds = [] } = useListFeeds();
  const { data: whitelistData, refetch: refetchWhitelist } = useListAudienceWhitelist();
  const addWhitelistMut = useAddAudienceWhitelist();
  const removeWhitelistMut = useRemoveAudienceWhitelist();
  const mineMut = useMineFeedAuthors();
  const [vipActor, setVipActor] = useState("");
  const [vipReason, setVipReason] = useState("vip");
  const [mineFeedId, setMineFeedId] = useState<string>("");
  const [minedAuthors, setMinedAuthors] = useState<MinedAuthor[]>([]);

  useEffect(() => {
    if (followRes?.settings && !followForm) setFollowForm(followRes.settings);
  }, [followRes, followForm]);

  useEffect(() => {
    if (unfollowRes?.settings && !unfollowForm) setUnfollowForm(unfollowRes.settings);
  }, [unfollowRes, unfollowForm]);

  async function saveFollow() {
    if (!followForm) return;
    setSavingFollow(true);
    try {
      const res = await apiJson<{ ok: boolean; settings: AutoFollowSettings }>("/api/follow-settings", {
        method: "POST",
        body: JSON.stringify(followForm),
      });
      setFollowForm(res.settings);
      toast.success("Auto-Follow settings saved");
      queryClient.invalidateQueries({ queryKey: ["/api/follow-settings"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save follow settings");
    } finally {
      setSavingFollow(false);
    }
  }

  async function saveUnfollow() {
    if (!unfollowForm) return;
    setSavingUnfollow(true);
    try {
      const res = await apiJson<{ ok: boolean; settings: AutoUnfollowSettings }>("/api/cron-settings", {
        method: "POST",
        body: JSON.stringify(unfollowForm),
      });
      setUnfollowForm(res.settings);
      toast.success("Auto-Unfollow settings saved");
      queryClient.invalidateQueries({ queryKey: ["/api/cron-settings"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save unfollow settings");
    } finally {
      setSavingUnfollow(false);
    }
  }

  async function triggerFollowRun() {
    try {
      const res = await apiJson<{ message?: string }>("/api/admin/trigger-follow", { method: "POST" });
      toast.success(res.message || "Auto-follow discovery started");
      setTimeout(() => refetchQueue(), 2000);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to trigger auto-follow");
    }
  }

  async function clearFollowQueue() {
    try {
      await apiJson("/api/auto-follow/queue-clear", { method: "POST" });
      toast.success("Completed follow queue entries cleared");
      refetchQueue();
    } catch {
      toast.error("Failed to clear follow queue");
    }
  }

  async function handleActorSearch(e: React.FormEvent) {
    e.preventDefault();
    if (!actorSearch.trim()) return;
    setSearchingActors(true);
    try {
      const res = await apiJson<{
        users: Array<{
          did: string;
          handle: string;
          displayName: string | null;
          avatar: string | null;
          followersCount: number;
        }>;
      }>(`/api/bluesky/search-actors?q=${encodeURIComponent(actorSearch.trim())}&limit=16`);
      setSearchResults(res.users);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Actor search failed");
    } finally {
      setSearchingActors(false);
    }
  }

  async function quickFollow(did: string, handle: string) {
    try {
      await apiJson("/api/bluesky/follow", {
        method: "POST",
        body: JSON.stringify({ did }),
      });
      toast.success(`Followed @${handle}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Follow failed");
    }
  }

  const followRatePct =
    followbackStats && followbackStats.totals.total > 0
      ? Math.round((followbackStats.totals.followedBack / followbackStats.totals.total) * 100)
      : 0;

  return (
    <div className="space-y-6">
      {/* Follow Queue & Conversion Metrics */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="p-4">
          <div className="text-xs text-muted-foreground">Auto-Follow Queue</div>
          <div className="mt-1 font-display text-2xl font-bold tabular-nums">
            {queueStatus?.pending ?? 0}
            <span className="ml-1.5 text-xs font-normal text-muted-foreground">pending</span>
          </div>
          <div className="mt-2 flex items-center gap-2">
            <Button size="sm" variant="outline" className="h-7 text-xs gap-1" onClick={triggerFollowRun}>
              <Play className="h-3 w-3" /> Run Now
            </Button>
            <Button size="sm" variant="ghost" className="h-7 text-xs gap-1" onClick={clearFollowQueue}>
              <Trash2 className="h-3 w-3" /> Clear Done
            </Button>
          </div>
        </Card>

        <Card className="p-4">
          <div className="text-xs text-muted-foreground">Follow-Back Conversion</div>
          <div className="mt-1 font-display text-2xl font-bold text-emerald-500 tabular-nums">
            {followRatePct}%
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            {followbackStats?.totals.followedBack ?? 0} / {followbackStats?.totals.total ?? 0} tracked
          </div>
        </Card>

        <Card className="p-4">
          <div className="text-xs text-muted-foreground">Awaiting Follow-Back</div>
          <div className="mt-1 font-display text-2xl font-bold tabular-nums">
            {followbackStats?.totals.pending ?? 0}
          </div>
          <div className="mt-1 text-xs text-muted-foreground">Auto-checked in cron slot 2</div>
        </Card>

        <Card className="p-4">
          <div className="text-xs text-muted-foreground">Recycled / Unfollowed</div>
          <div className="mt-1 font-display text-2xl font-bold tabular-nums">
            {followbackStats?.totals.unfollowed ?? 0}
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            Last scan: {timeAgo(unfollowForm?.lastRun)}
          </div>
        </Card>
      </div>

      {/* Auto-Follow & Auto-Unfollow Settings */}
      <div className="grid gap-6 lg:grid-cols-2">
        {followForm && (
          <Card>
            <CardHeader className="flex flex-row items-center justify-between pb-3">
              <div>
                <CardTitle className="flex items-center gap-2 text-base">
                  <UserPlus className="h-4 w-4 text-primary" />
                  Auto-Follow Discovery
                </CardTitle>
                <CardDescription>Targeted regional &amp; topical discovery rules</CardDescription>
              </div>
              <Switch
                checked={followForm.enabled}
                onCheckedChange={(v) => setFollowForm({ ...followForm, enabled: v })}
              />
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="space-y-1">
                  <Label className="text-[11px]">Max Per Cycle (0 = auto)</Label>
                  <Input
                    type="number"
                    min={0}
                    value={followForm.cap}
                    onChange={(e) => setFollowForm({ ...followForm, cap: Number(e.target.value) || 0 })}
                    className="h-8 font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px]">Wait Days Before Unfollow</Label>
                  <Input
                    type="number"
                    min={1}
                    value={followForm.followbackDays}
                    onChange={(e) =>
                      setFollowForm({ ...followForm, followbackDays: Number(e.target.value) || 7 })
                    }
                    className="h-8 font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px]">Min Followers</Label>
                  <Input
                    type="number"
                    min={0}
                    value={followForm.minFollowers}
                    onChange={(e) =>
                      setFollowForm({ ...followForm, minFollowers: Number(e.target.value) || 0 })
                    }
                    className="h-8 font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px]">Max Followers</Label>
                  <Input
                    type="number"
                    min={0}
                    value={followForm.maxFollowers}
                    onChange={(e) =>
                      setFollowForm({ ...followForm, maxFollowers: Number(e.target.value) || 50000 })
                    }
                    className="h-8 font-mono"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs">Target Markets / Niches</Label>
                <div className="flex flex-wrap gap-1.5">
                  {MARKET_OPTIONS.map((m) => {
                    const active = followForm.markets.includes(m);
                    return (
                      <button
                        key={m}
                        type="button"
                        onClick={() =>
                          setFollowForm({
                            ...followForm,
                            markets: active
                              ? followForm.markets.filter((x) => x !== m)
                              : [...followForm.markets, m],
                          })
                        }
                        className={cn(
                          "rounded-full border px-2.5 py-1 text-xs uppercase transition-colors",
                          active
                            ? "border-primary bg-primary text-primary-foreground font-medium"
                            : "border-border text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {m}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                <div className="sm:col-span-2 space-y-1">
                  <Label className="text-[11px]">Custom Discovery Keywords (comma-separated)</Label>
                  <Input
                    value={(followForm.customKeywords ?? []).join(", ")}
                    onChange={(e) =>
                      setFollowForm({
                        ...followForm,
                        customKeywords: e.target.value
                          .split(",")
                          .map((s) => s.trim())
                          .filter(Boolean),
                      })
                    }
                    placeholder="cloudflare workers, typescript, atproto"
                    className="h-8 text-xs"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px]">Min Follower/Following Ratio</Label>
                  <Input
                    type="number"
                    step={0.1}
                    min={0}
                    max={5}
                    value={followForm.minFollowRatio ?? 0.2}
                    onChange={(e) =>
                      setFollowForm({ ...followForm, minFollowRatio: Number(e.target.value) || 0 })
                    }
                    className="h-8 font-mono text-xs"
                  />
                </div>
              </div>

              <Button onClick={saveFollow} disabled={savingFollow} size="sm" className="gap-1.5">
                {savingFollow && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Save Auto-Follow Rules
              </Button>
            </CardContent>
          </Card>
        )}

        {unfollowForm && (
          <Card>
            <CardHeader className="flex flex-row items-center justify-between pb-3">
              <div>
                <CardTitle className="flex items-center gap-2 text-base">
                  <Settings2 className="h-4 w-4 text-primary" />
                  Auto-Unfollow Hygiene
                </CardTitle>
                <CardDescription>Automatically unfollow stale accounts not following back</CardDescription>
              </div>
              <Switch
                checked={unfollowForm.enabled}
                onCheckedChange={(v) => setUnfollowForm({ ...unfollowForm, enabled: v })}
              />
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-3 gap-3 text-xs">
                <div className="space-y-1">
                  <Label className="text-[11px]">Interval (days)</Label>
                  <Input
                    type="number"
                    min={1}
                    value={unfollowForm.intervalDays}
                    onChange={(e) =>
                      setUnfollowForm({ ...unfollowForm, intervalDays: Number(e.target.value) || 7 })
                    }
                    className="h-8 font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px]">Batch Cap</Label>
                  <Input
                    type="number"
                    min={0}
                    value={unfollowForm.cap}
                    onChange={(e) => setUnfollowForm({ ...unfollowForm, cap: Number(e.target.value) || 0 })}
                    className="h-8 font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px]">VIP Keep &gt; Flw</Label>
                  <Input
                    type="number"
                    min={0}
                    value={unfollowForm.minFollowersToKeep}
                    onChange={(e) =>
                      setUnfollowForm({ ...unfollowForm, minFollowersToKeep: Number(e.target.value) || 0 })
                    }
                    className="h-8 font-mono"
                  />
                </div>
              </div>

              {(followbackStats?.byMarket?.length ?? 0) > 0 && (
                <div className="space-y-1.5 rounded-lg border bg-muted/30 p-3 text-xs">
                  <div className="font-medium">Market Conversion Breakdown</div>
                  <div className="grid grid-cols-2 gap-2">
                    {followbackStats!.byMarket.slice(0, 4).map((m) => (
                      <div key={m.market} className="flex justify-between font-mono text-[11px]">
                        <span className="uppercase">{m.market}</span>
                        <span>
                          {m.followedBack}/{m.followed} ({m.rate ?? 0}%)
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap gap-2">
                <Button onClick={saveUnfollow} disabled={savingUnfollow} size="sm" className="gap-1.5">
                  {savingUnfollow && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Save Auto-Unfollow
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    apiJson("/api/admin/reset-scan", { method: "POST" }).then(() =>
                      toast.success("Scan cursor reset"),
                    )
                  }
                  className="gap-1.5"
                >
                  <RefreshCw className="h-3.5 w-3.5" /> Reset Cursor
                </Button>
              </div>
            </CardContent>
          </Card>
        )}
      </div>

      {/* Search & Follow Niche Accounts */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Search className="h-4 w-4 text-primary" />
            Discover Bluesky Creators by Topic
          </CardTitle>
          <CardDescription>Search actors across the Bluesky AppView and follow selectively</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <form onSubmit={handleActorSearch} className="flex gap-2">
            <Input
              value={actorSearch}
              onChange={(e) => setActorSearch(e.target.value)}
              placeholder="Search topic, handle, or bio (e.g. cloudflare, atproto, rust)..."
              className="h-9"
            />
            <Button type="submit" disabled={searchingActors} size="sm">
              {searchingActors ? <Loader2 className="h-4 w-4 animate-spin" /> : "Search"}
            </Button>
          </form>

          {searchResults.length > 0 && (
            <div className="grid gap-2.5 sm:grid-cols-2">
              {searchResults.map((u) => (
                <div key={u.did} className="flex items-center justify-between gap-2 rounded-xl border p-3 text-xs">
                  <div className="flex items-center gap-2.5 min-w-0">
                    {u.avatar && <img src={u.avatar} alt="" className="h-8 w-8 rounded-full shrink-0" />}
                    <div className="min-w-0">
                      <div className="font-semibold truncate">{u.displayName || u.handle}</div>
                      <div className="font-mono text-[11px] text-muted-foreground truncate">
                        @{u.handle} • {formatCompact(u.followersCount)}
                      </div>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs gap-1 shrink-0"
                    onClick={() => quickFollow(u.did, u.handle)}
                  >
                    <UserPlus className="h-3 w-3" /> Follow
                  </Button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* V3 Feed Author Miner & VIP Whitelist */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <Pickaxe className="h-4 w-4 text-primary" />
              Feed Author Miner
            </CardTitle>
            <CardDescription>
              Harvest top engaging creators from your custom feeds who you don&apos;t follow yet.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            <div className="flex flex-wrap gap-2">
              <select
                value={mineFeedId}
                onChange={(e) => setMineFeedId(e.target.value)}
                className="h-8 flex-1 rounded-md border border-input bg-background px-2 text-xs"
              >
                <option value="">Choose feed...</option>
                {feeds.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.displayName} (/{f.recordName})
                  </option>
                ))}
              </select>
              <Button
                size="sm"
                variant="outline"
                className="h-8 text-xs"
                disabled={mineMut.isPending || !mineFeedId}
                onClick={async () => {
                  const res = await mineMut.mutateAsync({
                    data: { feedId: Number(mineFeedId), queueToFollow: false, limit: 15 },
                  });
                  setMinedAuthors(res.authors ?? []);
                  toast.success(`Found ${res.authors?.length ?? 0} non-followed feed creators`);
                }}
              >
                Preview Top Authors
              </Button>
              <Button
                size="sm"
                className="h-8 text-xs gap-1"
                disabled={mineMut.isPending || !mineFeedId}
                onClick={async () => {
                  const res = await mineMut.mutateAsync({
                    data: { feedId: Number(mineFeedId), queueToFollow: true, limit: 15 },
                  });
                  setMinedAuthors(res.authors ?? []);
                  toast.success(`Queued ${res.enqueued ?? 0} authors into safe follow drip`);
                  refetchQueue();
                }}
              >
                Queue Top 15
              </Button>
            </div>

            {minedAuthors.length > 0 && (
              <div className="max-h-48 overflow-y-auto space-y-1.5">
                {minedAuthors.map((a) => (
                  <div key={a.did} className="flex items-center justify-between rounded-lg border px-2.5 py-1.5">
                    <span className="font-mono truncate">@{a.handle}</span>
                    <span className="text-muted-foreground font-mono text-[11px]">
                      {formatCompact(a.followersCount ?? 0)} flw · {a.feedEngagement7d ?? 0} eng
                    </span>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <Shield className="h-4 w-4 text-emerald-500" />
              VIP Never-Unfollow Whitelist
            </CardTitle>
            <CardDescription>
              Protected handles &amp; DIDs skipped by Auto-Unfollow, Bulk Unfollow, and Non-Follower Cleanup.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!vipActor.trim()) return;
                try {
                  await addWhitelistMut.mutateAsync({
                    data: { actor: vipActor.trim(), reason: vipReason.trim() || "vip" },
                  });
                  toast.success(`Protected @${vipActor.trim()} permanently`);
                  setVipActor("");
                  refetchWhitelist();
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : "Failed to whitelist VIP");
                }
              }}
              className="flex gap-2"
            >
              <Input
                value={vipActor}
                onChange={(e) => setVipActor(e.target.value)}
                placeholder="@handle.bsky.social or did:plc:..."
                className="h-8 text-xs flex-1"
              />
              <Input
                value={vipReason}
                onChange={(e) => setVipReason(e.target.value)}
                placeholder="reason"
                className="h-8 text-xs w-24"
              />
              <Button type="submit" size="sm" disabled={addWhitelistMut.isPending} className="h-8 text-xs">
                Protect
              </Button>
            </form>

            <div className="max-h-48 overflow-y-auto space-y-1.5">
              {(whitelistData?.items ?? []).length === 0 ? (
                <p className="text-muted-foreground py-2">No protected VIP accounts yet.</p>
              ) : (
                whitelistData!.items!.map((item) => (
                  <div
                    key={item.did}
                    className="flex items-center justify-between rounded-lg border px-2.5 py-1.5"
                  >
                    <div className="min-w-0">
                      <span className="font-mono font-medium">@{item.handle}</span>
                      <Badge variant="outline" className="ml-2 text-[10px]">
                        {item.reason}
                      </Badge>
                    </div>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-6 w-6 text-muted-foreground hover:text-destructive"
                      onClick={async () => {
                        await removeWhitelistMut.mutateAsync({ did: item.did! });
                        refetchWhitelist();
                      }}
                    >
                      <Trash2 className="h-3 w-3" />
                    </Button>
                  </div>
                ))
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
