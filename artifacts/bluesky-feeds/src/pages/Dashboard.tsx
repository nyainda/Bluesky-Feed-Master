import { useState } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  useGet7DayActivity,
  useGetBlueskyProfile,
  useGetD1Budget,
  useGetStatsOverview,
  useGetStatsPulse,
  useGetTopPosts,
  useListFeeds,
  useSnapshotFollowers,
} from "@workspace/api-client-react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { toast } from "sonner";
import {
  Activity,
  ArrowRight,
  Camera,
  CheckCircle2,
  Database,
  ExternalLink,
  Flame,
  Heart,
  Layers,
  PenSquare,
  RefreshCw,
  Repeat2,
  Sliders,
  Sparkles,
  Users,
  Zap,
} from "lucide-react";
import PageHeader from "@/components/PageHeader";
import ApiErrorAlert from "@/components/ApiErrorAlert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { apiJson } from "@/lib/auth";
import { atUriToBskyPostUrl, formatCompact, splitAlgoTags, timeAgo } from "@/lib/format";
import { cn } from "@/lib/utils";

const RANK_MODE_LABEL: Record<string, { label: string; color: string }> = {
  balanced: { label: "Balanced", color: "bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20" },
  velocity: { label: "Velocity", color: "bg-violet-500/10 text-violet-600 dark:text-violet-400 border-violet-500/20" },
  gravity: { label: "Gravity", color: "bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20" },
  discussion: { label: "Discussion", color: "bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border-indigo-500/20" },
  chronological: { label: "Chronological", color: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20" },
  curated: { label: "Curated", color: "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20" },
};

export default function Dashboard() {
  const queryClient = useQueryClient();
  const [triggeringIndex, setTriggeringIndex] = useState(false);

  const {
    data: overview,
    isLoading: loadingOverview,
    isError: overviewError,
    error: overviewErrObj,
    refetch: refetchOverview,
  } = useGetStatsOverview();
  const { data: feeds, isError: feedsError, error: feedsErrObj, refetch: refetchFeeds } = useListFeeds();
  const { data: pulse } = useGetStatsPulse();
  const { data: budget } = useGetD1Budget({ days: 7 });
  const { data: activity7d } = useGet7DayActivity();
  const { data: profile } = useGetBlueskyProfile();
  const { data: topPostsData = [] } = useGetTopPosts({ limit: 5, sortBy: "likes" });

  const snapshotMut = useSnapshotFollowers({
    mutation: {
      onSuccess: () => {
        toast.success("Follower snapshot recorded");
        queryClient.invalidateQueries({ queryKey: ["/api/bluesky/follower-growth"] });
      },
      onError: (err) => toast.error(`Snapshot failed: ${String(err)}`),
    },
  });

  async function handleTriggerIndex() {
    setTriggeringIndex(true);
    try {
      const res = await apiJson<{ ok: boolean; message?: string }>("/api/admin/trigger-index", {
        method: "POST",
      });
      toast.success(res.message || "Indexing started in background");
      setTimeout(() => {
        queryClient.invalidateQueries();
      }, 2500);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to trigger index");
    } finally {
      setTriggeringIndex(false);
    }
  }

  const readPct = budget?.today?.readPct ?? pulse?.budget?.readPct ?? 0;
  const writePct = budget?.today?.writePct ?? pulse?.budget?.writePct ?? 0;
  const rowsRead = budget?.today?.rowsRead ?? pulse?.budget?.rowsRead ?? 0;
  const rowsWritten = budget?.today?.rowsWritten ?? pulse?.budget?.rowsWritten ?? 0;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="ATProto Operations Center"
        title="Command Center"
        description="Real-time overview of custom Bluesky feeds, Jetstream indexing velocity, and Cloudflare D1 budget health."
        badge={
          <Badge
            variant="outline"
            className={cn(
              "gap-1.5 font-mono text-xs",
              pulse?.cron?.isHealthy
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                : "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400",
            )}
          >
            <span
              className={cn(
                "h-2 w-2 rounded-full",
                pulse?.cron?.isHealthy ? "bg-emerald-500 animate-pulse" : "bg-amber-500",
              )}
            />
            {pulse?.cron?.isHealthy ? "Cron Healthy" : "Cron Idle"}
          </Badge>
        }
        actions={
          <>
            <Button
              variant="outline"
              size="sm"
              onClick={() => snapshotMut.mutate()}
              disabled={snapshotMut.isPending}
              className="gap-1.5"
            >
              <Camera className="h-3.5 w-3.5" />
              Snapshot
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={handleTriggerIndex}
              disabled={triggeringIndex}
              className="gap-1.5"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", triggeringIndex && "animate-spin")} />
              Run Index Pass
            </Button>
            <Button size="sm" asChild className="gap-1.5">
              <Link href="/compose">
                <PenSquare className="h-3.5 w-3.5" />
                New Post
              </Link>
            </Button>
          </>
        }
      />

      {/* API / D1 Outage Alert */}
      {(overviewError || feedsError) && (
        <ApiErrorAlert
          title="Backend Worker or D1 Database Unavailable"
          error={feedsErrObj ?? overviewErrObj}
          onRetry={() => {
            refetchOverview();
            refetchFeeds();
          }}
        />
      )}

      {/* Publisher Identity Strip */}
      {profile && (
        <Card className="overflow-hidden border-primary/20 bg-gradient-to-r from-primary/8 via-card to-indigo-500/8">
          <CardContent className="flex flex-col gap-4 p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5">
            <div className="flex items-center gap-3.5 min-w-0">
              {profile.avatar ? (
                <img
                  src={profile.avatar}
                  alt={profile.handle}
                  className="h-12 w-12 rounded-full border-2 border-primary/30 object-cover shrink-0"
                />
              ) : (
                <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/15 text-primary font-display font-bold shrink-0">
                  {profile.handle.slice(0, 2).toUpperCase()}
                </div>
              )}
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-display font-bold truncate">
                    {profile.displayName || profile.handle}
                  </span>
                  <span className="font-mono text-xs text-muted-foreground">
                    @{profile.handle}
                  </span>
                </div>
                <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                  {profile.description || "Bluesky Feed Publisher & ATProto Studio"}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-4 text-xs sm:gap-6">
              <div>
                <div className="font-mono text-base font-bold tabular-nums">
                  {formatCompact(profile.followersCount)}
                </div>
                <div className="text-muted-foreground">Followers</div>
              </div>
              <div>
                <div className="font-mono text-base font-bold tabular-nums">
                  {formatCompact(profile.followsCount)}
                </div>
                <div className="text-muted-foreground">Following</div>
              </div>
              <div>
                <div className="font-mono text-base font-bold tabular-nums">
                  {formatCompact(profile.postsCount)}
                </div>
                <div className="text-muted-foreground">Posts</div>
              </div>
              <Button variant="secondary" size="sm" asChild className="gap-1">
                <Link href="/audience">
                  Audience
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Primary KPI Grid */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground">
              Active Custom Feeds
            </CardTitle>
            <Layers className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="font-display text-2xl font-bold tabular-nums">
              {loadingOverview ? "—" : overview?.activeFeeds ?? 0}
              <span className="ml-1.5 text-sm font-normal text-muted-foreground">
                / {overview?.totalFeeds ?? 0}
              </span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {(feeds ?? []).filter((f) => Boolean(f.publishedAt)).length} published to ATProto
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground">
              Indexed Corpus
            </CardTitle>
            <Database className="h-4 w-4 text-sky-500" />
          </CardHeader>
          <CardContent>
            <div className="font-display text-2xl font-bold tabular-nums">
              {loadingOverview ? "—" : formatCompact(overview?.totalPosts ?? 0)}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {(overview?.postsLast1h ?? 0).toLocaleString()} added in the last hour
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground">
              24h Ingestion Velocity
            </CardTitle>
            <Zap className="h-4 w-4 text-amber-500" />
          </CardHeader>
          <CardContent>
            <div className="font-display text-2xl font-bold tabular-nums">
              {loadingOverview ? "—" : formatCompact(overview?.postsLast24h ?? 0)}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Last tick slot: {pulse?.cron?.lastSlot || "standby"}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground">
              D1 Read Headroom
            </CardTitle>
            <Activity className="h-4 w-4 text-emerald-500" />
          </CardHeader>
          <CardContent>
            <div className="font-display text-2xl font-bold tabular-nums">
              {Math.max(0, Math.round((100 - readPct) * 10) / 10)}%
            </div>
            <p className="mt-1 font-mono text-xs text-muted-foreground tabular-nums">
              {formatCompact(rowsRead)} / 5M reads today
            </p>
          </CardContent>
        </Card>
      </div>

      {/* 7-Day Activity Chart & Cloudflare D1 Budget Guardrail */}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader className="flex flex-row items-center justify-between">
            <div>
              <CardTitle className="text-base">7-Day Feed Indexing Throughput</CardTitle>
              <CardDescription>Daily posts matched &amp; stored across all feeds</CardDescription>
            </div>
            <Button variant="ghost" size="sm" asChild>
              <Link href="/analytics" className="gap-1 text-xs">
                Full Analytics <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </Button>
          </CardHeader>
          <CardContent className="h-64">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={activity7d ?? []} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                <defs>
                  <linearGradient id="dashActivityGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="hsl(var(--primary))" stopOpacity={0.35} />
                    <stop offset="95%" stopColor="hsl(var(--primary))" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
                <XAxis
                  dataKey="day"
                  tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }}
                  tickFormatter={(v) => String(v).slice(5)}
                />
                <YAxis tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "hsl(var(--card))",
                    borderColor: "hsl(var(--border))",
                    borderRadius: "8px",
                    fontSize: "12px",
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="count"
                  name="Indexed Posts"
                  stroke="hsl(var(--primary))"
                  strokeWidth={2}
                  fill="url(#dashActivityGrad)"
                />
              </AreaChart>
            </ResponsiveContainer>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Database className="h-4 w-4 text-primary" />
              Cloudflare Free-Tier Guard
            </CardTitle>
            <CardDescription>Live D1 &amp; Cron resource budget usage</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-1.5">
              <div className="flex justify-between text-xs">
                <span className="text-muted-foreground">Daily Row Reads</span>
                <span className="font-mono font-semibold tabular-nums">
                  {formatCompact(rowsRead)} / 5M ({readPct}%)
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={cn(
                    "h-full transition-all",
                    readPct >= 80 ? "bg-rose-500" : readPct >= 50 ? "bg-amber-500" : "bg-emerald-500",
                  )}
                  style={{ width: `${Math.max(2, Math.min(100, readPct))}%` }}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex justify-between text-xs">
                <span className="text-muted-foreground">Daily Row Writes</span>
                <span className="font-mono font-semibold tabular-nums">
                  {formatCompact(rowsWritten)} / 100K ({writePct}%)
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={cn(
                    "h-full transition-all",
                    writePct >= 80 ? "bg-rose-500" : writePct >= 50 ? "bg-amber-500" : "bg-sky-500",
                  )}
                  style={{ width: `${Math.max(2, Math.min(100, writePct))}%` }}
                />
              </div>
            </div>

            <div className="rounded-lg border border-border/70 bg-muted/40 p-3 text-xs space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Cron Trigger</span>
                <span className="font-mono font-medium">*/3 * * * * (480/day)</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Tag Index Table</span>
                <span className="flex items-center gap-1 font-medium text-emerald-600 dark:text-emerald-400">
                  <CheckCircle2 className="h-3.5 w-3.5" /> Normalized
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Jetstream Last Run</span>
                <span className="font-mono text-muted-foreground">
                  {pulse?.cron?.jetstreamLastRun ? timeAgo(pulse.cron.jetstreamLastRun) : "pending"}
                </span>
              </div>
            </div>

            <Button variant="outline" size="sm" asChild className="w-full gap-1.5">
              <Link href="/settings">
                <Sparkles className="h-3.5 w-3.5" />
                Open MCP &amp; Infra Hub
              </Link>
            </Button>
          </CardContent>
        </Card>
      </div>

      {/* Feeds Roster + Top Posts */}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader className="flex flex-row items-center justify-between">
            <div>
              <CardTitle className="text-base">Custom Algorithmic Feeds</CardTitle>
              <CardDescription>Click any feed to configure its rules, keywords, and preview</CardDescription>
            </div>
            <Button variant="outline" size="sm" asChild>
              <Link href="/feeds" className="gap-1.5">
                <Sliders className="h-3.5 w-3.5" /> Manage Feeds
              </Link>
            </Button>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {!feeds || feeds.length === 0 ? (
              <div className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">
                No custom feeds yet.{" "}
                <Link href="/feeds" className="font-medium text-primary underline">
                  Create your first feed
                </Link>
              </div>
            ) : (
              feeds.map((feed) => {
                const mode = RANK_MODE_LABEL[feed.rankingMode || "balanced"] ?? RANK_MODE_LABEL.balanced;
                return (
                  <Link
                    key={feed.id}
                    href={`/feeds/${feed.id}`}
                    className="flex flex-col gap-2 rounded-xl border border-border/70 bg-card/60 p-3.5 transition-all hover:border-primary/40 hover:bg-muted/30 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={cn(
                            "h-2 w-2 rounded-full",
                            feed.isActive ? "bg-emerald-500" : "bg-muted-foreground/40",
                          )}
                        />
                        <span className="font-display font-semibold truncate">{feed.displayName}</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          /{feed.recordName}
                        </span>
                        <Badge variant="outline" className={cn("text-[10px]", mode.color)}>
                          {mode.label}
                        </Badge>
                        {feed.publishedAt && (
                          <Badge variant="secondary" className="text-[10px]">
                            Published
                          </Badge>
                        )}
                      </div>
                      {feed.description && (
                        <p className="line-clamp-1 text-xs text-muted-foreground">
                          {feed.description}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-4 shrink-0 text-xs">
                      <div className="text-right">
                        <div className="font-mono font-semibold tabular-nums">
                          {formatCompact(feed.postCount)}
                        </div>
                        <div className="text-[10px] text-muted-foreground">total posts</div>
                      </div>
                      <div className="text-right">
                        <div className="font-mono font-semibold text-primary tabular-nums">
                          +{feed.postsLast1h ?? 0}/1h
                        </div>
                        <div className="text-[10px] text-muted-foreground">
                          +{feed.postsLast24h ?? 0}/24h
                        </div>
                      </div>
                      <ArrowRight className="h-4 w-4 text-muted-foreground" />
                    </div>
                  </Link>
                );
              })
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <div>
              <CardTitle className="flex items-center gap-1.5 text-base">
                <Flame className="h-4 w-4 text-orange-500" />
                Top Indexed Posts
              </CardTitle>
              <CardDescription>Highest engagement across feeds</CardDescription>
            </div>
            <Button variant="ghost" size="sm" asChild>
              <Link href="/posts" className="text-xs">
                All Posts
              </Link>
            </Button>
          </CardHeader>
          <CardContent className="space-y-3">
            {topPostsData.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">
                No top engagement posts recorded yet.
              </p>
            ) : (
              topPostsData.map((p) => {
                const url = atUriToBskyPostUrl(p.uri, p.author);
                return (
                  <div
                    key={p.uri}
                    className="rounded-lg border border-border/60 bg-muted/25 p-3 text-xs space-y-1.5"
                  >
                    <p className="line-clamp-2 text-foreground leading-relaxed">{p.text}</p>
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <div className="flex items-center gap-3 font-mono tabular-nums">
                        <span className="flex items-center gap-1 text-rose-500">
                          <Heart className="h-3 w-3" /> {p.likes}
                        </span>
                        <span className="flex items-center gap-1 text-emerald-500">
                          <Repeat2 className="h-3 w-3" /> {p.reposts}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {splitAlgoTags(p.algoTags)
                          .slice(0, 1)
                          .map((t) => (
                            <Badge key={t} variant="secondary" className="text-[10px]">
                              {t}
                            </Badge>
                          ))}
                        {url && (
                          <a
                            href={url}
                            target="_blank"
                            rel="noreferrer"
                            className="text-primary hover:underline"
                            aria-label="Open post on Bluesky"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </a>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
