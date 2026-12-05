import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  getGetFollowersQueryKey,
  getGetFollowingQueryKey,
  getGetNotFollowingBackQueryKey,
  useBulkFollow,
  useBulkUnfollow,
  useGetFollowers,
  useGetFollowing,
  useGetNotFollowingBack,
  useUnfollowNonFollowers,
} from "@workspace/api-client-react";
import { toast } from "sonner";
import {
  CheckSquare,
  ExternalLink,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Shield,
  Square,
  Trash2,
  UserMinus,
  UserPlus,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { apiJson } from "@/lib/auth";
import { formatCompact } from "@/lib/format";
import { cn } from "@/lib/utils";

interface CampaignStatus {
  ok: boolean;
  scan?: {
    inProgress?: boolean;
    pagesDone?: number;
    cursor?: string | null;
  };
  queue?: {
    pending?: number;
    done?: number;
    failed?: number;
    total?: number;
  };
  totalUnfollowedEver?: number;
  lastDrain?: string | null;
  lastCronTick?: string | null;
  rateLimitUntil?: string | null;
}

export default function ConnectionsTab() {
  const queryClient = useQueryClient();
  const [subTab, setSubTab] = useState<"not-back" | "followers" | "following">("not-back");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [unfollowDays, setUnfollowDays] = useState(14);

  const { data: followersData, isFetching: loadingFollowers } = useGetFollowers(
    { limit: 50 },
    { query: { queryKey: getGetFollowersQueryKey({ limit: 50 }), enabled: subTab === "followers" } },
  );
  const { data: followingData, isFetching: loadingFollowing } = useGetFollowing(
    { limit: 50 },
    { query: { queryKey: getGetFollowingQueryKey({ limit: 50 }), enabled: subTab === "following" } },
  );
  const {
    data: notBackData,
    isFetching: loadingNotBack,
    refetch: refetchNotBack,
  } = useGetNotFollowingBack({
    query: { queryKey: getGetNotFollowingBackQueryKey(), enabled: subTab === "not-back" },
  });

  const { data: campaign, refetch: refetchCampaign } = useQuery({
    queryKey: ["/api/bluesky/unfollow-campaign/status"],
    queryFn: () => apiJson<CampaignStatus>("/api/bluesky/unfollow-campaign/status"),
    refetchInterval: 30_000,
  });

  const bulkFollowMut = useBulkFollow();
  const bulkUnfollowMut = useBulkUnfollow();
  const unfollowNonFollowersMut = useUnfollowNonFollowers();

  const currentUsers =
    subTab === "followers"
      ? followersData?.users ?? []
      : subTab === "following"
        ? followingData?.users ?? []
        : notBackData?.users ?? [];

  const isLoadingList =
    (subTab === "followers" && loadingFollowers) ||
    (subTab === "following" && loadingFollowing) ||
    (subTab === "not-back" && loadingNotBack);

  function toggleSelect(did: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(did)) next.delete(did);
      else next.add(did);
      return next;
    });
  }

  async function protectVip(did: string, handle: string) {
    try {
      await apiJson("/api/audience/whitelist", {
        method: "POST",
        body: JSON.stringify({ did, handle, reason: "vip-connections" }),
      });
      toast.success(`Protected @${handle} on VIP Never-Unfollow Whitelist`);
      queryClient.invalidateQueries({ queryKey: ["/api/audience/whitelist"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to whitelist VIP");
    }
  }

  function selectAllVisible() {
    if (selected.size === currentUsers.length && currentUsers.length > 0) {
      setSelected(new Set());
    } else {
      setSelected(new Set(currentUsers.map((u) => u.did)));
    }
  }

  async function handleBulkFollow() {
    const dids = [...selected];
    if (dids.length === 0) return;
    try {
      const res = await bulkFollowMut.mutateAsync({ data: { dids } });
      toast.success(res.message || `Followed ${res.succeeded} users`);
      setSelected(new Set());
      queryClient.invalidateQueries({ queryKey: ["/api/bluesky/following"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Bulk follow failed");
    }
  }

  async function handleBulkUnfollow() {
    const selectedUsers = currentUsers.filter((u) => selected.has(u.did));
    if (selectedUsers.length === 0) return;
    try {
      const followUris = selectedUsers.map((u) => u.followUri).filter((x): x is string => Boolean(x));
      const res = await bulkUnfollowMut.mutateAsync({
        data: { dids: selectedUsers.map((u) => u.did), followUris },
      });
      toast.success(res.message || `Unfollowed ${res.succeeded} accounts`);
      setSelected(new Set());
      refetchNotBack();
      queryClient.invalidateQueries({ queryKey: ["/api/bluesky/following"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Bulk unfollow failed");
    }
  }

  async function handleScheduleQueueUnfollow() {
    const items = currentUsers
      .filter((u) => selected.has(u.did))
      .map((u) => ({ did: u.did, followUri: u.followUri || undefined }));
    if (items.length === 0) return;
    try {
      await apiJson("/api/bluesky/unfollow-schedule", {
        method: "POST",
        body: JSON.stringify({ items }),
      });
      toast.success(`Queued ${items.length} accounts for rate-safe unfollow drain`);
      setSelected(new Set());
      refetchCampaign();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to queue unfollows");
    }
  }

  async function handleCampaignAction(action: "start" | "stop" | "restart" | "retry-failed") {
    try {
      if (action === "start") {
        await apiJson("/api/bluesky/queue-all-following", { method: "POST" });
        toast.success("Unfollow scan queued");
      } else if (action === "stop") {
        await apiJson("/api/bluesky/queue-all-following", { method: "DELETE" });
        toast.success("Scan cancelled");
      } else if (action === "restart") {
        await apiJson("/api/bluesky/unfollow-campaign/restart", { method: "POST" });
        toast.success("Queue cleared & scan restarted");
      } else {
        const res = await apiJson<{ retried?: number }>("/api/admin/retry-failed-unfollows", {
          method: "POST",
        });
        toast.success(`Re-queued ${res.retried ?? 0} failed items`);
      }
      refetchCampaign();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Campaign action failed");
    }
  }

  return (
    <div className="space-y-6">
      {/* Unfollow Queue Campaign Bar */}
      <Card>
        <CardHeader className="pb-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle className="text-base">Rate-Safe Unfollow Queue &amp; Cleanup</CardTitle>
            <CardDescription>
              Background queue processes safely across cron ticks without hitting Bluesky PDS rate limits.
            </CardDescription>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => handleCampaignAction("start")} className="gap-1.5">
              <Play className="h-3.5 w-3.5" /> Scan All Following
            </Button>
            {campaign?.scan?.inProgress && (
              <Button size="sm" variant="outline" onClick={() => handleCampaignAction("stop")} className="gap-1.5">
                <Trash2 className="h-3.5 w-3.5" /> Cancel Scan
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => handleCampaignAction("retry-failed")} className="gap-1.5">
              <RotateCcw className="h-3.5 w-3.5" /> Retry Failed
            </Button>
          </div>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-4 text-xs">
          <div className="rounded-lg border bg-muted/30 p-3">
            <div className="font-mono text-lg font-bold tabular-nums">{campaign?.queue?.pending ?? 0}</div>
            <div className="text-muted-foreground">Pending Queue</div>
          </div>
          <div className="rounded-lg border bg-muted/30 p-3">
            <div className="font-mono text-lg font-bold text-emerald-500 tabular-nums">
              {campaign?.queue?.done ?? 0}
            </div>
            <div className="text-muted-foreground">Processed</div>
          </div>
          <div className="rounded-lg border bg-muted/30 p-3">
            <div className="font-mono text-lg font-bold text-rose-500 tabular-nums">
              {campaign?.queue?.failed ?? 0}
            </div>
            <div className="text-muted-foreground">Failed</div>
          </div>
          <div className="rounded-lg border bg-muted/30 p-3">
            <div className="font-mono text-lg font-bold tabular-nums">
              {campaign?.totalUnfollowedEver ?? 0}
            </div>
            <div className="text-muted-foreground">All-Time Unfollowed</div>
          </div>
        </CardContent>
      </Card>

      {/* Audience List Explorer */}
      <Card>
        <CardHeader className="border-b border-border/60 pb-3 space-y-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap gap-1 rounded-lg border bg-muted/40 p-1 text-xs">
              {[
                { id: "not-back", label: "Not Following Back" },
                { id: "followers", label: "Followers" },
                { id: "following", label: "Following" },
              ].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => {
                    setSubTab(t.id as typeof subTab);
                    setSelected(new Set());
                  }}
                  className={cn(
                    "rounded-md px-3 py-1.5 transition-colors",
                    subTab === t.id ? "bg-card text-foreground font-medium shadow-xs" : "text-muted-foreground",
                  )}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs">
                <span className="text-muted-foreground">Non-followers &gt;</span>
                <input
                  type="number"
                  min={1}
                  max={90}
                  value={unfollowDays}
                  onChange={(e) => setUnfollowDays(Number(e.target.value) || 14)}
                  className="w-10 bg-transparent font-mono text-center focus:outline-none"
                />
                <span className="text-muted-foreground">days</span>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-xs text-rose-500"
                  disabled={unfollowNonFollowersMut.isPending}
                  onClick={() =>
                    unfollowNonFollowersMut.mutate(
                      { data: { withinDays: unfollowDays } },
                      {
                        onSuccess: (res) => toast.success(res.message || "Cleaned up stale non-followers"),
                        onError: () => toast.error("Cleanup failed"),
                      },
                    )
                  }
                >
                  Clean
                </Button>
              </div>
              <Button variant="outline" size="sm" onClick={selectAllVisible} className="gap-1.5 h-8 text-xs">
                {selected.size > 0 && selected.size === currentUsers.length ? (
                  <CheckSquare className="h-3.5 w-3.5 text-primary" />
                ) : (
                  <Square className="h-3.5 w-3.5" />
                )}
                Select All ({currentUsers.length})
              </Button>
            </div>
          </div>

          {selected.size > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/30 bg-primary/10 px-3 py-2 text-xs">
              <span className="font-medium">{selected.size} selected</span>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" onClick={handleBulkFollow} className="h-7 gap-1 text-xs">
                  <UserPlus className="h-3.5 w-3.5" /> Follow Selected
                </Button>
                <Button size="sm" variant="outline" onClick={handleScheduleQueueUnfollow} className="h-7 gap-1 text-xs">
                  Queue Safe Unfollow
                </Button>
                <Button size="sm" variant="destructive" onClick={handleBulkUnfollow} className="h-7 gap-1 text-xs">
                  <UserMinus className="h-3.5 w-3.5" /> Unfollow Selected
                </Button>
              </div>
            </div>
          )}
        </CardHeader>

        <CardContent className="p-4">
          {isLoadingList ? (
            <div className="flex justify-center py-12 text-muted-foreground">
              <Loader2 className="h-6 w-6 animate-spin" />
            </div>
          ) : currentUsers.length === 0 ? (
            <div className="py-12 text-center text-xs text-muted-foreground">
              {subTab === "not-back" ? (
                <div className="space-y-2">
                  <p>No non-followers found in this sample or click refresh to scan Bluesky.</p>
                  <Button size="sm" variant="outline" onClick={() => refetchNotBack()} className="gap-1.5">
                    <RefreshCw className="h-3.5 w-3.5" /> Scan Now
                  </Button>
                </div>
              ) : (
                "No accounts returned."
              )}
            </div>
          ) : (
            <div className="grid gap-2.5 md:grid-cols-2">
              {currentUsers.map((u) => {
                const checked = selected.has(u.did);
                return (
                  <div
                    key={u.did}
                    onClick={() => toggleSelect(u.did)}
                    className={cn(
                      "flex items-center justify-between gap-3 rounded-xl border p-3 text-xs cursor-pointer transition-colors",
                      checked ? "border-primary bg-primary/8" : "hover:bg-muted/40",
                    )}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {}}
                        className="rounded border-border"
                      />
                      {u.avatar ? (
                        <img src={u.avatar} alt="" className="h-9 w-9 rounded-full object-cover shrink-0" />
                      ) : (
                        <div className="h-9 w-9 rounded-full bg-muted flex items-center justify-center font-bold shrink-0">
                          {u.handle.slice(0, 2).toUpperCase()}
                        </div>
                      )}
                      <div className="min-w-0">
                        <div className="font-semibold truncate">{u.displayName || u.handle}</div>
                        <div className="font-mono text-[11px] text-muted-foreground truncate">
                          @{u.handle}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0" onClick={(e) => e.stopPropagation()}>
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {formatCompact(u.followersCount)} flw
                      </Badge>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-muted-foreground hover:text-emerald-500"
                        title="Protect on VIP Never-Unfollow Whitelist"
                        onClick={() => protectVip(u.did, u.handle)}
                      >
                        <Shield className="h-3.5 w-3.5" />
                      </Button>
                      <a
                        href={`https://bsky.app/profile/${u.handle}`}
                        target="_blank"
                        rel="noreferrer"
                        className="text-muted-foreground hover:text-primary"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
