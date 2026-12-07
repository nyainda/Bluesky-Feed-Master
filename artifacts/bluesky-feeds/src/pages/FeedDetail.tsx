import { useEffect, useState } from "react";
import { Link, useRoute } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  getGetFeedHourlyQueryKey,
  getGetFeedInteractionsQueryKey,
  getGetFeedKeywordsQueryKey,
  getGetFeedQueryKey,
  getGetFeedTopAuthorsQueryKey,
  useAddFeedKeyword,
  useDeleteFeedKeyword,
  useGetFeed,
  useGetFeedHourly,
  useGetFeedInteractions,
  useGetFeedKeywords,
  useGetFeedTopAuthors,
  useUpdateFeed,
  type FeedFilterConfig,
} from "@workspace/api-client-react";
import {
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
  ArrowLeft,
  Check,
  Copy,
  ExternalLink,
  Globe,
  Loader2,
  Plus,
  Rss,
  Sparkles,
  Tag,
  X,
  Zap,
} from "lucide-react";
import PageHeader from "@/components/PageHeader";
import ApiErrorAlert from "@/components/ApiErrorAlert";
import FeedRulesPanel from "@/components/feeds/FeedRulesPanel";
import FeedPreviewPane from "@/components/feeds/FeedPreviewPane";
import FeedLabTab from "@/components/feeds/FeedLabTab";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { apiJson, resolveApiUrl } from "@/lib/auth";
import { cn } from "@/lib/utils";

interface AutoAmplifySettings {
  enabled: boolean;
  likeEnabled: boolean;
  repostEnabled: boolean;
  minScore: number;
  maxPerRun: number;
}

interface FeedBoostSettings {
  enabled: boolean;
  minLikes: number;
  maxPerRun: number;
  windowHours: number;
  likeEnabled: boolean;
  repostEnabled: boolean;
}

export default function FeedDetail() {
  const [, params] = useRoute("/feeds/:id");
  const feedId = parseInt(params?.id || "0", 10);
  const queryClient = useQueryClient();

  const {
    data: feed,
    isLoading,
    isError: feedError,
    error: feedErrObj,
    refetch: refetchFeed,
    isFetching: fetchingFeed,
  } = useGetFeed(feedId, {
    query: { queryKey: getGetFeedQueryKey(feedId), enabled: feedId > 0 },
  });
  const { data: keywords = [] } = useGetFeedKeywords(feedId, {
    query: { queryKey: getGetFeedKeywordsQueryKey(feedId), enabled: feedId > 0 },
  });
  const { data: interactions } = useGetFeedInteractions(feedId, {
    query: { queryKey: getGetFeedInteractionsQueryKey(feedId), enabled: feedId > 0 },
  });
  const { data: topAuthors = [] } = useGetFeedTopAuthors(feedId, {
    query: { queryKey: getGetFeedTopAuthorsQueryKey(feedId), enabled: feedId > 0 },
  });
  const { data: hourly = [] } = useGetFeedHourly(feedId, {
    query: { queryKey: getGetFeedHourlyQueryKey(feedId), enabled: feedId > 0 },
  });

  const { data: configStatus } = useQuery({
    queryKey: ["/api/config/status"],
    queryFn: () => apiJson<{ publisherDid?: string | null }>("/api/config/status"),
    staleTime: 300_000,
  });

  const { data: suggestions } = useQuery({
    queryKey: [`/api/feeds/${feedId}/keyword-suggestions`],
    queryFn: () =>
      apiJson<
        | Array<{ word: string; count: number }>
        | { suggestions?: Array<{ word: string; count: number }> }
      >(`/api/feeds/${feedId}/keyword-suggestions`),
    enabled: feedId > 0,
  });

  const suggestionItems = Array.isArray(suggestions)
    ? suggestions
    : Array.isArray(suggestions?.suggestions)
      ? suggestions.suggestions
      : [];

  const { data: autoAmplify, refetch: refetchAmplify } = useQuery({
    queryKey: [`/api/feeds/${feedId}/auto-amplify`],
    queryFn: () => apiJson<AutoAmplifySettings>(`/api/feeds/${feedId}/auto-amplify`),
    enabled: feedId > 0,
  });

  const { data: boostSettings, refetch: refetchBoost } = useQuery({
    queryKey: [`/api/feeds/${feedId}/boost`],
    queryFn: () => apiJson<FeedBoostSettings>(`/api/feeds/${feedId}/boost`),
    enabled: feedId > 0,
  });

  const updateFeedMut = useUpdateFeed();
  const addKwMut = useAddFeedKeyword();
  const deleteKwMut = useDeleteFeedKeyword();

  const [newKw, setNewKw] = useState("");
  const [newKwKind, setNewKwKind] = useState<"include" | "exclude">("include");
  const [editName, setEditName] = useState("");
  const [editDesc, setEditDesc] = useState("");
  const [avatarUrl, setAvatarUrl] = useState("");
  const [publishing, setPublishing] = useState(false);
  const [copiedUri, setCopiedUri] = useState(false);

  const [ampForm, setAmpForm] = useState<AutoAmplifySettings | null>(null);
  const [boostForm, setBoostForm] = useState<FeedBoostSettings | null>(null);

  useEffect(() => {
    if (feed) {
      setEditName(feed.displayName);
      setEditDesc(feed.description ?? "");
      setAvatarUrl(feed.avatarUrl ?? "");
    }
  }, [feed]);

  useEffect(() => {
    if (autoAmplify && !ampForm) setAmpForm(autoAmplify);
  }, [autoAmplify, ampForm]);

  useEffect(() => {
    if (boostSettings && !boostForm) setBoostForm(boostSettings);
  }, [boostSettings, boostForm]);

  if (feedError) {
    return (
      <div className="space-y-4">
        <Link href="/feeds" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-3.5 w-3.5" /> Back to Feeds
        </Link>
        <ApiErrorAlert
          title="Could not load feed configuration"
          error={feedErrObj}
          onRetry={() => refetchFeed()}
          retrying={fetchingFeed}
        />
      </div>
    );
  }

  if (!feedId || (!isLoading && !feed)) {
    return (
      <Card className="p-8 text-center">
        <p className="text-muted-foreground">Feed not found.</p>
        <Button asChild variant="outline" className="mt-4">
          <Link href="/feeds">Back to Feeds</Link>
        </Button>
      </Card>
    );
  }

  const publisherDid = configStatus?.publisherDid;
  const feedAtUri =
    publisherDid && feed ? `at://${publisherDid}/app.bsky.feed.generator/${feed.recordName}` : null;
  const bskyFeedWebUrl =
    publisherDid && feed ? `https://bsky.app/profile/${publisherDid}/feed/${feed.recordName}` : null;

  async function handleAddKeyword(kwInput?: string, kindOverride?: "include" | "exclude") {
    const raw = (kwInput ?? newKw).trim();
    if (!raw) return;
    const parts = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const kind = kindOverride ?? newKwKind;
    try {
      for (const word of parts) {
        await addKwMut.mutateAsync({ id: feedId, data: { keyword: word, kind } });
      }
      if (!kwInput) setNewKw("");
      queryClient.invalidateQueries({ queryKey: [`/api/feeds/${feedId}/keywords`] });
      queryClient.invalidateQueries({ queryKey: [`/api/feeds/${feedId}/keyword-suggestions`] });
      toast.success(`Added ${parts.length} ${kind} keyword${parts.length > 1 ? "s" : ""}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to add keyword");
    }
  }

  async function handleDeleteKeyword(kwId: number) {
    try {
      await deleteKwMut.mutateAsync({ id: feedId, keywordId: kwId });
      queryClient.invalidateQueries({ queryKey: [`/api/feeds/${feedId}/keywords`] });
    } catch {
      toast.error("Failed to remove keyword");
    }
  }

  async function handleSaveMeta(e: React.FormEvent) {
    e.preventDefault();
    try {
      await updateFeedMut.mutateAsync({
        id: feedId,
        data: {
          displayName: editName.trim(),
          description: editDesc.trim() || null,
          avatarUrl: avatarUrl.trim() || null,
        },
      });
      queryClient.invalidateQueries({ queryKey: [`/api/feeds/${feedId}`] });
      queryClient.invalidateQueries({ queryKey: ["/api/feeds"] });
      toast.success("Feed profile saved");
    } catch {
      toast.error("Failed to update feed details");
    }
  }

  async function handleSaveRules(nextMode: string, nextConfig: FeedFilterConfig) {
    try {
      await updateFeedMut.mutateAsync({
        id: feedId,
        data: { rankingMode: nextMode, filterConfig: nextConfig },
      });
      queryClient.invalidateQueries({ queryKey: [`/api/feeds/${feedId}`] });
      queryClient.invalidateQueries({ queryKey: ["/api/feeds"] });
      toast.success("Ranking & filter rules saved");
    } catch {
      toast.error("Failed to save rules");
    }
  }

  async function handlePublish() {
    setPublishing(true);
    try {
      const res = await apiJson<{ uri: string; acceptsInteractions?: boolean }>(
        `/api/feeds/${feedId}/publish`,
        {
          method: "POST",
          body: JSON.stringify({ avatarUrl: avatarUrl.trim() || undefined }),
        },
      );
      toast.success(`Published to Bluesky! (${res.uri})`);
      queryClient.invalidateQueries({ queryKey: [`/api/feeds/${feedId}`] });
      queryClient.invalidateQueries({ queryKey: ["/api/feeds"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to publish feed");
    } finally {
      setPublishing(false);
    }
  }

  async function handleSaveAutomation() {
    try {
      if (ampForm) {
        await apiJson(`/api/feeds/${feedId}/auto-amplify`, {
          method: "POST",
          body: JSON.stringify(ampForm),
        });
        refetchAmplify();
      }
      if (boostForm) {
        await apiJson(`/api/feeds/${feedId}/boost`, {
          method: "POST",
          body: JSON.stringify(boostForm),
        });
        refetchBoost();
      }
      toast.success("Feed automation settings updated");
    } catch {
      toast.error("Failed to save automation settings");
    }
  }

  const safeKeywords = Array.isArray(keywords) ? keywords : [];
  const safeTopAuthors = Array.isArray(topAuthors) ? topAuthors : [];
  const safeHourly = Array.isArray(hourly) ? hourly : [];
  const includeKws = safeKeywords.filter((k) => (k.kind || "include") === "include");
  const excludeKws = safeKeywords.filter((k) => k.kind === "exclude");

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Link href="/feeds" className="inline-flex items-center gap-1 hover:text-foreground">
          <ArrowLeft className="h-3.5 w-3.5" /> All Feeds
        </Link>
        <span>/</span>
        <span className="font-mono">{feed?.recordName ?? "..."}</span>
      </div>

      <PageHeader
        eyebrow="Split-Pane Feed Studio"
        title={feed?.displayName ?? "Loading Feed..."}
        description={feed?.description ?? undefined}
        badge={
          feed && (
            <div className="flex items-center gap-2">
              <Badge variant={feed.publishedAt ? "default" : "secondary"}>
                {feed.publishedAt ? "Published on ATProto" : "Draft"}
              </Badge>
              <Badge variant="outline" className="font-mono capitalize">
                {feed.rankingMode || "balanced"}
              </Badge>
            </div>
          )
        }
        actions={
          feed && (
            <>
              {feedAtUri && (
                <Button
                  variant="outline"
                  size="sm"
                  className="gap-1.5 font-mono text-xs"
                  onClick={() => {
                    navigator.clipboard.writeText(feedAtUri);
                    setCopiedUri(true);
                    toast.success("AT URI copied");
                    setTimeout(() => setCopiedUri(false), 1800);
                  }}
                >
                  {copiedUri ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                  AT URI
                </Button>
              )}
              <Button variant="outline" size="sm" asChild className="gap-1.5">
                <a href={resolveApiUrl(`/api/feeds/${feed.id}/rss`)} target="_blank" rel="noreferrer">
                  <Rss className="h-3.5 w-3.5" /> RSS
                </a>
              </Button>
              {bskyFeedWebUrl && feed.publishedAt && (
                <Button variant="outline" size="sm" asChild className="gap-1.5">
                  <a href={bskyFeedWebUrl} target="_blank" rel="noreferrer">
                    <ExternalLink className="h-3.5 w-3.5" /> Open on Bluesky
                  </a>
                </Button>
              )}
              <Button size="sm" onClick={handlePublish} disabled={publishing} className="gap-1.5">
                {publishing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Globe className="h-3.5 w-3.5" />}
                {feed.publishedAt ? "Re-publish Feed" : "Publish to Bluesky"}
              </Button>
            </>
          )
        }
      />

      {feed && (
        <div className="grid gap-6 xl:grid-cols-12 items-start">
          {/* Left Studio Workbench */}
          <div className="xl:col-span-7 space-y-4">
            <Tabs defaultValue="keywords" className="w-full">
              <TabsList className="grid w-full grid-cols-5">
                <TabsTrigger value="keywords">Keywords</TabsTrigger>
                <TabsTrigger value="rules">Rules &amp; Rank</TabsTrigger>
                <TabsTrigger value="lab">Feed Lab</TabsTrigger>
                <TabsTrigger value="telemetry">Telemetry</TabsTrigger>
                <TabsTrigger value="profile">Profile &amp; Auto</TabsTrigger>
              </TabsList>

              <TabsContent value="keywords" className="mt-4 space-y-4">
                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="flex items-center gap-2 text-base">
                      <Tag className="h-4 w-4 text-primary" />
                      Keyword Triggers
                    </CardTitle>
                    <CardDescription>
                      Add include keywords (matched in Jetstream &amp; Search) or negative exclude terms.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        handleAddKeyword();
                      }}
                      className="flex flex-col gap-2 sm:flex-row"
                    >
                      <select
                        value={newKwKind}
                        onChange={(e) => setNewKwKind(e.target.value as "include" | "exclude")}
                        className="h-9 rounded-md border border-input bg-background px-2.5 text-xs"
                      >
                        <option value="include">Include (+)</option>
                        <option value="exclude">Exclude (-)</option>
                      </select>
                      <Input
                        value={newKw}
                        onChange={(e) => setNewKw(e.target.value)}
                        placeholder="Add keyword or comma-separated list..."
                        className="h-9 flex-1"
                      />
                      <Button type="submit" size="sm" disabled={addKwMut.isPending} className="gap-1">
                        <Plus className="h-3.5 w-3.5" /> Add
                      </Button>
                    </form>

                    <div className="space-y-2">
                      <div className="text-xs font-medium text-muted-foreground">
                        Include Keywords ({includeKws.length})
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {includeKws.length === 0 ? (
                          <span className="text-xs text-muted-foreground">None yet — add keywords above.</span>
                        ) : (
                          includeKws.map((k) => (
                            <Badge key={k.id} variant="secondary" className="gap-1.5 py-1 px-2.5 text-xs">
                              <span>{k.keyword}</span>
                              <button
                                type="button"
                                onClick={() => handleDeleteKeyword(k.id)}
                                className="hover:text-destructive"
                                aria-label={`Remove ${k.keyword}`}
                              >
                                <X className="h-3 w-3" />
                              </button>
                            </Badge>
                          ))
                        )}
                      </div>
                    </div>

                    {excludeKws.length > 0 && (
                      <div className="space-y-2 border-t border-border/50 pt-3">
                        <div className="text-xs font-medium text-rose-500">
                          Exclude Terms ({excludeKws.length})
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {excludeKws.map((k) => (
                            <Badge
                              key={k.id}
                              variant="outline"
                              className="gap-1.5 border-rose-500/30 bg-rose-500/10 py-1 px-2.5 text-xs text-rose-500"
                            >
                              <span>-{k.keyword}</span>
                              <button
                                type="button"
                                onClick={() => handleDeleteKeyword(k.id)}
                                className="hover:opacity-75"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            </Badge>
                          ))}
                        </div>
                      </div>
                    )}
                  </CardContent>
                </Card>

                {/* Co-occurring Keyword Suggestions */}
                {suggestionItems.length > 0 && (
                  <Card>
                    <CardHeader className="pb-2">
                      <CardTitle className="flex items-center gap-2 text-sm">
                        <Sparkles className="h-4 w-4 text-amber-500" />
                        Trending Co-Occurring Topics
                      </CardTitle>
                      <CardDescription className="text-xs">
                        Extracted from high-performing posts already matched by this feed. Click to add.
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="flex flex-wrap gap-1.5">
                      {suggestionItems.map((s) => (
                        <Button
                          key={s.word}
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => handleAddKeyword(s.word, "include")}
                          className="h-7 gap-1.5 text-xs"
                        >
                          <Plus className="h-3 w-3 text-primary" />
                          {s.word}
                          <span className="font-mono text-[10px] text-muted-foreground">({s.count})</span>
                        </Button>
                      ))}
                    </CardContent>
                  </Card>
                )}
              </TabsContent>

              <TabsContent value="rules" className="mt-4">
                <FeedRulesPanel
                  feedId={feed.id}
                  rankingMode={feed.rankingMode || "balanced"}
                  filterConfig={feed.filterConfig ?? {}}
                  saving={updateFeedMut.isPending}
                  onSave={handleSaveRules}
                  onSyncedList={() => queryClient.invalidateQueries({ queryKey: [`/api/feeds/${feedId}`] })}
                />
              </TabsContent>

              <TabsContent value="lab" className="mt-4">
                <FeedLabTab
                  feedId={feed.id}
                  currentMode={feed.rankingMode || "balanced"}
                  currentConfig={feed.filterConfig ?? {}}
                />
              </TabsContent>

              <TabsContent value="telemetry" className="mt-4 space-y-4">
                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-base">ATProto `sendInteractions` Feedback</CardTitle>
                    <CardDescription>
                      Signals sent by Bluesky users (“Show more”, “Show less”, likes, reposts) tune future rankings automatically.
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    {(() => {
                      const rawEvents = (
                        interactions as { events?: Array<{ event: string; count: number }> } | undefined
                      )?.events;
                      const summaryMap: Record<string, number> =
                        interactions?.summary && Object.keys(interactions.summary).length > 0
                          ? interactions.summary
                          : Array.isArray(rawEvents)
                            ? Object.fromEntries(rawEvents.map((e) => [e.event, e.count]))
                            : {};
                      if (Object.keys(summaryMap).length === 0) {
                        return (
                          <p className="py-4 text-xs text-muted-foreground">
                            No user interaction feedback logged yet. Re-publish your feed with `acceptsInteractions` enabled to start collecting signals.
                          </p>
                        );
                      }
                      return (
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                          {Object.entries(summaryMap).map(([evt, cnt]) => (
                            <div key={evt} className="rounded-lg border bg-muted/30 p-3">
                              <div className="font-mono text-lg font-bold tabular-nums">{cnt}</div>
                              <div className="truncate text-[11px] text-muted-foreground">
                                {evt.split("#").pop() || evt}
                              </div>
                            </div>
                          ))}
                        </div>
                      );
                    })()}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-base">Hourly Feed Volume (Last 24h)</CardTitle>
                  </CardHeader>
                  <CardContent className="h-52">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={safeHourly} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
                        <XAxis
                          dataKey="hour"
                          tick={{ fontSize: 10, fill: "hsl(var(--muted-foreground))" }}
                          tickFormatter={(h) => String(h).slice(11, 16)}
                        />
                        <YAxis tick={{ fontSize: 10, fill: "hsl(var(--muted-foreground))" }} />
                        <Tooltip
                          contentStyle={{
                            backgroundColor: "hsl(var(--card))",
                            borderColor: "hsl(var(--border))",
                            borderRadius: "8px",
                            fontSize: "12px",
                          }}
                        />
                        <Bar dataKey="count" name="Posts" fill="hsl(var(--primary))" radius={[4, 4, 0, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-base">Top Authors in Feed</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2">
                    {safeTopAuthors.length === 0 ? (
                      <p className="text-xs text-muted-foreground">No author activity recorded yet.</p>
                    ) : (
                      safeTopAuthors.map((a) => (
                        <div
                          key={a.did}
                          className="flex items-center justify-between rounded-lg border border-border/60 px-3 py-2 text-xs"
                        >
                          <a
                            href={`https://bsky.app/profile/${a.did}`}
                            target="_blank"
                            rel="noreferrer"
                            className="font-mono text-primary hover:underline truncate max-w-[240px]"
                          >
                            {a.did}
                          </a>
                          <div className="flex items-center gap-3 font-mono tabular-nums text-muted-foreground">
                            <span>{a.postCount} posts</span>
                            <span>{a.latestPostAt ? new Date(a.latestPostAt).toLocaleDateString() : "—"}</span>
                          </div>
                        </div>
                      ))
                    )}
                  </CardContent>
                </Card>
              </TabsContent>

              <TabsContent value="profile" className="mt-4 space-y-4">
                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-base">Feed Identity &amp; Metadata</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <form onSubmit={handleSaveMeta} className="space-y-3">
                      <div className="space-y-1.5">
                        <Label htmlFor="edit-name">Display Name</Label>
                        <Input
                          id="edit-name"
                          value={editName}
                          onChange={(e) => setEditName(e.target.value)}
                          required
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="edit-desc">Description</Label>
                        <textarea
                          id="edit-desc"
                          rows={3}
                          value={editDesc}
                          onChange={(e) => setEditDesc(e.target.value)}
                          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="edit-avatar">Avatar Image URL (optional PNG/JPG for publish)</Label>
                        <Input
                          id="edit-avatar"
                          value={avatarUrl}
                          onChange={(e) => setAvatarUrl(e.target.value)}
                          placeholder="https://..."
                        />
                      </div>
                      <Button type="submit" disabled={updateFeedMut.isPending} size="sm">
                        Save Identity
                      </Button>
                    </form>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="flex items-center gap-2 text-base">
                      <Zap className="h-4 w-4 text-amber-500" />
                      Auto-Amplify &amp; Feed Boost
                    </CardTitle>
                    <CardDescription>
                      Automatically like or repost top-scoring posts from this feed using your publisher account.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    {ampForm && (
                      <div className="space-y-2 rounded-lg border p-3">
                        <div className="flex items-center justify-between">
                          <span className="text-sm font-medium">Auto-Amplify Top Ranked</span>
                          <Switch
                            checked={ampForm.enabled}
                            onCheckedChange={(v) => setAmpForm({ ...ampForm, enabled: v })}
                          />
                        </div>
                        <div className="grid grid-cols-2 gap-2 text-xs">
                          <label className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={ampForm.likeEnabled}
                              onChange={(e) => setAmpForm({ ...ampForm, likeEnabled: e.target.checked })}
                            />
                            Like matching posts
                          </label>
                          <label className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={ampForm.repostEnabled}
                              onChange={(e) => setAmpForm({ ...ampForm, repostEnabled: e.target.checked })}
                            />
                            Repost matching posts
                          </label>
                        </div>
                      </div>
                    )}

                    {boostForm && (
                      <div className="space-y-2 rounded-lg border p-3">
                        <div className="flex items-center justify-between">
                          <span className="text-sm font-medium">Viral Spike Feed Boost</span>
                          <Switch
                            checked={boostForm.enabled}
                            onCheckedChange={(v) => setBoostForm({ ...boostForm, enabled: v })}
                          />
                        </div>
                        <div className="grid grid-cols-2 gap-3 text-xs">
                          <div className="space-y-1">
                            <Label className="text-[11px]">Min Likes Threshold</Label>
                            <Input
                              type="number"
                              min={1}
                              value={boostForm.minLikes}
                              onChange={(e) =>
                                setBoostForm({ ...boostForm, minLikes: Number(e.target.value) || 5 })
                              }
                              className="h-8 font-mono"
                            />
                          </div>
                          <div className="space-y-1">
                            <Label className="text-[11px]">Window (hours)</Label>
                            <Input
                              type="number"
                              min={1}
                              max={72}
                              value={boostForm.windowHours}
                              onChange={(e) =>
                                setBoostForm({ ...boostForm, windowHours: Number(e.target.value) || 12 })
                              }
                              className="h-8 font-mono"
                            />
                          </div>
                        </div>
                      </div>
                    )}

                    <Button onClick={handleSaveAutomation} size="sm" variant="secondary">
                      Save Automation Settings
                    </Button>
                  </CardContent>
                </Card>
              </TabsContent>
            </Tabs>
          </div>

          {/* Right Split-Pane Preview */}
          <div className="xl:col-span-5">
            <FeedPreviewPane
              feedId={feed.id}
              displayName={feed.displayName}
              recordName={feed.recordName}
            />
          </div>
        </div>
      )}
    </div>
  );
}
