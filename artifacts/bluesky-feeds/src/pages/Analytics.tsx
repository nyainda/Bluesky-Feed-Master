import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  useGet7DayActivity,
  useGetBestTimeToPost,
  useGetBlueskyProfile,
  useGetD1Budget,
  useGetEngagementOverview,
  useGetHashtagAnalysis,
  useGetMyPosts,
  useGetTopFeeds,
  useGetTopPosts,
  useSyncEngagement,
} from "@workspace/api-client-react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { toast } from "sonner";
import {
  BarChart3,
  Clock,
  Database,
  ExternalLink,
  Hash,
  Heart,
  Loader2,
  MessageSquare,
  RefreshCw,
  Repeat2,
  TrendingUp,
} from "lucide-react";
import PageHeader from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { atUriToBskyPostUrl, formatCompact, splitAlgoTags, timeAgo } from "@/lib/format";
import { cn } from "@/lib/utils";

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export default function Analytics() {
  const queryClient = useQueryClient();
  const [sortBy, setSortBy] = useState<"likes" | "reposts" | "replies" | "total">("likes");

  const { data: overview } = useGetEngagementOverview();
  const { data: budget } = useGetD1Budget({ days: 14 });
  const { data: activity7d = [] } = useGet7DayActivity();
  const { data: topFeeds = [] } = useGetTopFeeds();
  const { data: topPostsData = [] } = useGetTopPosts({ limit: 15, sortBy });
  const { data: bestTime } = useGetBestTimeToPost();
  const { data: hashtagsData } = useGetHashtagAnalysis();
  const { data: profile } = useGetBlueskyProfile();
  const { data: myPosts } = useGetMyPosts({ limit: 15 });

  const syncMut = useSyncEngagement({
    mutation: {
      onSuccess: (res) => {
        toast.success(`Synced engagement for ${res.updated} posts (${res.errors} errors)`);
        queryClient.invalidateQueries({ queryKey: ["/api/stats/top-posts"] });
        queryClient.invalidateQueries({ queryKey: ["/api/stats/engagement-overview"] });
      },
      onError: () => toast.error("Failed to sync Bluesky engagement"),
    },
  });

  const hashtags = (hashtagsData as { hashtags?: Array<{ tag: string; postCount: number; totalEngagement: number; avgEngagement: number }> } | undefined)?.hashtags ?? [];
  const budgetHistory = budget?.history ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Deep Telemetry"
        title="Feed & Platform Analytics"
        description="Track post performance, D1 database read/write efficiency, hashtag velocity, and publisher post engagement."
        actions={
          <Button
            variant="outline"
            size="sm"
            onClick={() => syncMut.mutate({ data: {} })}
            disabled={syncMut.isPending}
            className="gap-1.5"
          >
            {syncMut.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            Sync Engagement
          </Button>
        }
      />

      {/* Engagement Overview Strip */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground">Total Likes Indexed</CardTitle>
            <Heart className="h-4 w-4 text-rose-500" />
          </CardHeader>
          <CardContent>
            <div className="font-display text-2xl font-bold tabular-nums">
              {formatCompact(overview?.totalLikes ?? 0)}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Avg {(overview?.avgLikesPerPost ?? 0).toFixed(1)} likes per synced post
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground">Total Reposts</CardTitle>
            <Repeat2 className="h-4 w-4 text-emerald-500" />
          </CardHeader>
          <CardContent>
            <div className="font-display text-2xl font-bold tabular-nums">
              {formatCompact(overview?.totalReposts ?? 0)}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {(overview?.totalQuotes ?? 0).toLocaleString()} quote-posts tracked
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground">Synced Coverage</CardTitle>
            <TrendingUp className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="font-display text-2xl font-bold tabular-nums">
              {formatCompact(overview?.syncedPosts ?? 0)}
              <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                / {formatCompact(overview?.totalPosts ?? 0)}
              </span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">Total engagement score: {formatCompact(overview?.totalEngagement ?? 0)}</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground">D1 Queries Today</CardTitle>
            <Database className="h-4 w-4 text-sky-500" />
          </CardHeader>
          <CardContent>
            <div className="font-display text-2xl font-bold tabular-nums">
              {formatCompact(budget?.today?.queries ?? 0)}
            </div>
            <p className="mt-1 font-mono text-xs text-muted-foreground tabular-nums">
              {budget?.today?.readPct ?? 0}% of 5M daily cap
            </p>
          </CardContent>
        </Card>
      </div>

      <Tabs defaultValue="feeds" className="w-full">
        <TabsList className="grid w-full grid-cols-4 max-w-2xl">
          <TabsTrigger value="feeds">Feed Volume</TabsTrigger>
          <TabsTrigger value="budget">D1 Resource Telemetry</TabsTrigger>
          <TabsTrigger value="top-posts">Top Engaged Posts</TabsTrigger>
          <TabsTrigger value="creator">Creator Insights</TabsTrigger>
        </TabsList>

        <TabsContent value="feeds" className="mt-4 grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">7-Day Post Volume</CardTitle>
              <CardDescription>Daily posts matching active feeds</CardDescription>
            </CardHeader>
            <CardContent className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={activity7d} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
                  <XAxis dataKey="day" tick={{ fontSize: 11 }} tickFormatter={(v) => String(v).slice(5)} />
                  <YAxis tick={{ fontSize: 11 }} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: "hsl(var(--card))",
                      borderColor: "hsl(var(--border))",
                      borderRadius: "8px",
                    }}
                  />
                  <Area type="monotone" dataKey="count" stroke="hsl(var(--primary))" fill="hsl(var(--primary) / 0.2)" />
                </AreaChart>
              </ResponsiveContainer>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Feed Distribution</CardTitle>
              <CardDescription>Cached post totals across configured feeds</CardDescription>
            </CardHeader>
            <CardContent className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={topFeeds} layout="vertical" margin={{ top: 8, right: 16, left: 10, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" horizontal={false} />
                  <XAxis type="number" tick={{ fontSize: 11 }} />
                  <YAxis dataKey="displayName" type="category" width={110} tick={{ fontSize: 11 }} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: "hsl(var(--card))",
                      borderColor: "hsl(var(--border))",
                      borderRadius: "8px",
                    }}
                  />
                  <Bar dataKey="postCount" name="Posts" fill="hsl(var(--primary))" radius={[0, 4, 4, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="budget" className="mt-4 space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <Database className="h-4 w-4 text-primary" />
                Cloudflare D1 14-Day Row Reads &amp; Writes
              </CardTitle>
              <CardDescription>
                Real-time telemetry recorded from D1 query metadata against the 5M reads/day and 100K writes/day limits.
              </CardDescription>
            </CardHeader>
            <CardContent className="h-72">
              {budgetHistory.length === 0 ? (
                <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                  D1 budget telemetry starts accumulating right after V2 migration runs.
                </div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={budgetHistory} margin={{ top: 8, right: 16, left: -8, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
                    <XAxis dataKey="day" tick={{ fontSize: 11 }} tickFormatter={(d) => String(d).slice(5)} />
                    <YAxis tick={{ fontSize: 11 }} tickFormatter={(v) => formatCompact(Number(v))} />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: "hsl(var(--card))",
                        borderColor: "hsl(var(--border))",
                        borderRadius: "8px",
                      }}
                    />
                    <Bar dataKey="rowsRead" name="Rows Read" fill="hsl(var(--primary))" radius={[4, 4, 0, 0]} />
                    <Bar dataKey="rowsWritten" name="Rows Written" fill="#10b981" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="top-posts" className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">Sorted by Bluesky engagement</span>
            <div className="flex gap-1 rounded-lg border bg-card p-0.5 text-xs">
              {(["likes", "reposts", "replies", "total"] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setSortBy(s)}
                  className={cn(
                    "rounded-md px-2.5 py-1 capitalize",
                    sortBy === s ? "bg-primary text-primary-foreground font-medium" : "text-muted-foreground",
                  )}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            {topPostsData.map((p) => {
              const url = atUriToBskyPostUrl(p.uri, p.author);
              return (
                <Card key={p.uri} className="p-4 space-y-2.5">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span className="font-mono truncate max-w-[200px]">{p.author}</span>
                    <span className="font-mono">{timeAgo(p.indexedAt)}</span>
                  </div>
                  <p className="text-sm line-clamp-3 leading-relaxed">{p.text}</p>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
                    <div className="flex items-center gap-3 font-mono tabular-nums text-muted-foreground">
                      <span className="flex items-center gap-1 text-rose-500">
                        <Heart className="h-3.5 w-3.5" /> {p.likes}
                      </span>
                      <span className="flex items-center gap-1 text-emerald-500">
                        <Repeat2 className="h-3.5 w-3.5" /> {p.reposts}
                      </span>
                      <span className="flex items-center gap-1">
                        <MessageSquare className="h-3.5 w-3.5" /> {p.replies}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {splitAlgoTags(p.algoTags)
                        .slice(0, 2)
                        .map((t) => (
                          <Badge key={t} variant="secondary" className="text-[10px]">
                            {t}
                          </Badge>
                        ))}
                      {url && (
                        <a href={url} target="_blank" rel="noreferrer" className="text-primary">
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      )}
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>
        </TabsContent>

        <TabsContent value="creator" className="mt-4 grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <Clock className="h-4 w-4 text-primary" />
                Best Posting Windows
              </CardTitle>
              <CardDescription>
                {bestTime
                  ? `Peak engagement window: ${DAY_NAMES[bestTime.bestDay] ?? ""} around ${String(bestTime.bestHour).padStart(2, "0")}:00 UTC`
                  : "Computed from your published post history"}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-2 max-h-72 overflow-y-auto">
              {(bestTime?.hourly ?? [])
                .slice()
                .sort((a, b) => b.avgEngagement - a.avgEngagement)
                .slice(0, 8)
                .map((slot, idx) => (
                  <div
                    key={`${slot.dayOfWeek}-${slot.hour}`}
                    className="flex items-center justify-between rounded-lg border px-3 py-2 text-xs"
                  >
                    <div className="flex items-center gap-2">
                      <Badge variant="outline" className="font-mono text-[10px]">
                        #{idx + 1}
                      </Badge>
                      <span className="font-medium">
                        {DAY_NAMES[slot.dayOfWeek] ?? "Day"} • {String(slot.hour).padStart(2, "0")}:00 UTC
                      </span>
                    </div>
                    <div className="font-mono text-muted-foreground tabular-nums">
                      avg {slot.avgEngagement.toFixed(1)} eng ({slot.postCount} posts)
                    </div>
                  </div>
                ))}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <Hash className="h-4 w-4 text-primary" />
                Hashtag Performance ({profile ? `@${profile.handle}` : "Publisher"})
              </CardTitle>
              <CardDescription>Top performing hashtags across your account posts</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2 max-h-72 overflow-y-auto">
              {hashtags.length === 0 ? (
                <p className="text-xs text-muted-foreground">No hashtag data found in recent posts.</p>
              ) : (
                hashtags.slice(0, 10).map((h) => (
                  <div key={h.tag} className="flex items-center justify-between rounded-lg border px-3 py-2 text-xs">
                    <span className="font-mono font-semibold text-primary">#{h.tag}</span>
                    <div className="flex items-center gap-3 font-mono tabular-nums text-muted-foreground">
                      <span>{h.postCount} posts</span>
                      <span>avg {h.avgEngagement.toFixed(1)}</span>
                    </div>
                  </div>
                ))
              )}
              {(myPosts?.posts?.length ?? 0) > 0 && (
                <div className="pt-2 border-t text-xs text-muted-foreground flex items-center justify-between">
                  <span className="flex items-center gap-1">
                    <BarChart3 className="h-3.5 w-3.5" /> Analyzed {myPosts?.stats.postCount ?? 0} publisher posts
                  </span>
                  <span className="font-mono">{myPosts?.stats.totalLikes ?? 0} total likes</span>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
