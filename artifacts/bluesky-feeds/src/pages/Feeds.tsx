import { useMemo, useState } from "react";
import { Link, useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  useAddFeedKeyword,
  useCreateFeed,
  useDeleteFeed,
  useListFeeds,
  useUpdateFeed,
} from "@workspace/api-client-react";
import { toast } from "sonner";
import {
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Flame,
  LayoutGrid,
  List as ListIcon,
  Plus,
  Rss,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import PageHeader from "@/components/PageHeader";
import ApiErrorAlert from "@/components/ApiErrorAlert";
import BlueskyRadarModal from "@/components/feeds/BlueskyRadarModal";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { resolveApiUrl } from "@/lib/auth";
import { formatCompact, timeAgo } from "@/lib/format";
import { cn } from "@/lib/utils";

const RANKING_PRESETS = [
  { id: "balanced", title: "Balanced Quality", desc: "Engagement + author trust + recency decay + interaction feedback" },
  { id: "velocity", title: "Rising Velocity", desc: "Boosts fast-accelerating new discussions cleanly" },
  { id: "gravity", title: "Gravity Viral", desc: "HackerNews-style engagement divided by (age + 2)^G" },
  { id: "discussion", title: "Deep Discussion", desc: "Prioritizes replies, quotes & substantive posts" },
  { id: "chronological", title: "Chronological", desc: "Pure reverse-chronological live stream" },
  { id: "curated", title: "Curated Editorial", desc: "Heavily rewards author quality & list allowlists" },
] as const;

const COMMON_LANGS = ["en", "es", "ja", "fr", "de", "pt"];

export default function Feeds() {
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();

  const { data: feeds, isLoading, isError, error, refetch, isFetching } = useListFeeds();
  const createFeedMut = useCreateFeed();
  const addKeywordMut = useAddFeedKeyword();
  const updateFeedMut = useUpdateFeed();
  const deleteFeedMut = useDeleteFeed();

  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "published" | "draft" | "paused">("all");
  const [viewMode, setViewMode] = useState<"cards" | "table">("cards");

  // Create Feed Wizard state
  const [radarOpen, setRadarOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [displayName, setDisplayName] = useState("");
  const [recordName, setRecordName] = useState("");
  const [slugManual, setSlugManual] = useState(false);
  const [description, setDescription] = useState("");
  const [rankingMode, setRankingMode] = useState<
    "balanced" | "chronological" | "velocity" | "curated" | "gravity" | "discussion"
  >("balanced");
  const [includeKeywordsRaw, setIncludeKeywordsRaw] = useState("");
  const [excludeKeywordsRaw, setExcludeKeywordsRaw] = useState("");
  const [selectedLangs, setSelectedLangs] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<{ id: number; displayName: string } | null>(null);

  function handleNameChange(val: string) {
    setDisplayName(val);
    if (!slugManual) {
      setRecordName(
        val
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 30),
      );
    }
  }

  function resetWizard() {
    setDisplayName("");
    setRecordName("");
    setSlugManual(false);
    setDescription("");
    setRankingMode("balanced");
    setIncludeKeywordsRaw("");
    setExcludeKeywordsRaw("");
    setSelectedLangs([]);
  }

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!displayName.trim() || !recordName.trim()) {
      toast.error("Display name and URL slug are required");
      return;
    }
    setCreating(true);
    try {
      const excludeKeywords = excludeKeywordsRaw
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);

      const created = await createFeedMut.mutateAsync({
        data: {
          recordName: recordName.trim(),
          displayName: displayName.trim(),
          description: description.trim() || null,
          rankingMode,
          filterConfig: {
            matchMode: "any",
            excludeKeywords,
            langs: selectedLangs,
            mediaOnly: "all",
            excludeReplies: false,
            minChars: 20,
            minLikes: 0,
            minAuthorScore: 0,
            allowedAuthors: [],
            blockedAuthors: [],
            sourceLists: [],
          },
        },
      });

      const includeKeywords = includeKeywordsRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      for (const kw of includeKeywords) {
        await addKeywordMut.mutateAsync({ id: created.id, data: { keyword: kw, kind: "include" } });
      }
      for (const ex of excludeKeywords) {
        await addKeywordMut.mutateAsync({ id: created.id, data: { keyword: ex, kind: "exclude" } });
      }

      toast.success(`Feed "${created.displayName}" created`);
      queryClient.invalidateQueries({ queryKey: ["/api/feeds"] });
      setCreateOpen(false);
      resetWizard();
      navigate(`/feeds/${created.id}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to create feed");
    } finally {
      setCreating(false);
    }
  }

  async function handleToggleActive(id: number, current: boolean) {
    try {
      await updateFeedMut.mutateAsync({ id, data: { isActive: !current } });
      queryClient.invalidateQueries({ queryKey: ["/api/feeds"] });
      toast.success(!current ? "Feed activated" : "Feed paused");
    } catch {
      toast.error("Failed to toggle feed state");
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    try {
      await deleteFeedMut.mutateAsync({ id: deleteTarget.id });
      queryClient.invalidateQueries({ queryKey: ["/api/feeds"] });
      toast.success(`Deleted "${deleteTarget.displayName}"`);
      setDeleteTarget(null);
    } catch {
      toast.error("Failed to delete feed");
    }
  }

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (feeds ?? []).filter((f) => {
      if (statusFilter === "published" && !f.publishedAt) return false;
      if (statusFilter === "draft" && f.publishedAt) return false;
      if (statusFilter === "paused" && f.isActive) return false;
      if (!q) return true;
      return (
        f.displayName.toLowerCase().includes(q) ||
        f.recordName.toLowerCase().includes(q) ||
        (f.description ?? "").toLowerCase().includes(q)
      );
    });
  }, [feeds, search, statusFilter]);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Algorithm Studio"
        title="Custom Bluesky Feeds"
        description="Build keyword rules, exclusion filters, ranking presets, and Starter Pack allowlists for each feed generator."
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={() => setRadarOpen(true)} className="gap-1.5">
              <Sparkles className="h-4 w-4 text-amber-500" />
              Trends Radar
            </Button>
            <Button onClick={() => setCreateOpen(true)} className="gap-1.5 shadow-sm">
              <Plus className="h-4 w-4" />
              Create Feed
            </Button>
          </div>
        }
      />

      {/* Toolbar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter feeds..."
              className="pl-8 h-9"
            />
          </div>
          <div className="flex items-center rounded-lg border border-border bg-card p-0.5 text-xs">
            {(["all", "published", "draft", "paused"] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setStatusFilter(tab)}
                className={cn(
                  "rounded-md px-2.5 py-1 capitalize transition-colors",
                  statusFilter === tab
                    ? "bg-primary text-primary-foreground font-medium"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {tab}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-1 rounded-lg border border-border bg-card p-0.5 self-start sm:self-auto">
          <Button
            variant={viewMode === "cards" ? "secondary" : "ghost"}
            size="sm"
            className="h-7 px-2.5 gap-1 text-xs"
            onClick={() => setViewMode("cards")}
          >
            <LayoutGrid className="h-3.5 w-3.5" /> Cards
          </Button>
          <Button
            variant={viewMode === "table" ? "secondary" : "ghost"}
            size="sm"
            className="h-7 px-2.5 gap-1 text-xs"
            onClick={() => setViewMode("table")}
          >
            <ListIcon className="h-3.5 w-3.5" /> Table
          </Button>
        </div>
      </div>

      {/* Feed List */}
      {isError && (
        <ApiErrorAlert
          title="Could not load your custom feeds"
          error={error}
          onRetry={() => refetch()}
          retrying={isFetching}
        />
      )}

      {isLoading ? (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {[1, 2, 3].map((i) => (
            <Card key={i} className="h-48 animate-pulse bg-muted/40" />
          ))}
        </div>
      ) : isError ? null : filtered.length === 0 ? (
        <Card className="border-dashed py-14 text-center">
          <CardContent className="space-y-3">
            <Sparkles className="mx-auto h-8 w-8 text-primary/70" />
            <div className="font-display text-lg font-semibold">No matching feeds</div>
            <p className="mx-auto max-w-md text-sm text-muted-foreground">
              Adjust your search filter or launch a new custom Bluesky algorithmic feed.
            </p>
            <Button onClick={() => setCreateOpen(true)} className="gap-1.5">
              <Plus className="h-4 w-4" /> Create Your First Feed
            </Button>
          </CardContent>
        </Card>
      ) : viewMode === "cards" ? (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {filtered.map((feed) => (
            <Card
              key={feed.id}
              className="group flex flex-col justify-between transition-all hover:border-primary/40 hover:shadow-md"
            >
              <CardHeader className="pb-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <Link
                      href={`/feeds/${feed.id}`}
                      className="flex items-center gap-1.5 font-display text-base font-bold hover:text-primary transition-colors"
                    >
                      <span className="truncate">{feed.displayName}</span>
                      <ArrowUpRight className="h-3.5 w-3.5 shrink-0 opacity-60 group-hover:opacity-100" />
                    </Link>
                    <p className="mt-0.5 font-mono text-xs text-muted-foreground">
                      /{feed.recordName}
                    </p>
                  </div>
                  <Switch
                    checked={feed.isActive}
                    onCheckedChange={() => handleToggleActive(feed.id, feed.isActive)}
                    aria-label={`Toggle ${feed.displayName}`}
                  />
                </div>
                <CardDescription className="mt-2 line-clamp-2 min-h-[2.5rem] text-xs">
                  {feed.description || "No description provided yet."}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="text-[11px] capitalize">
                    {feed.rankingMode || "balanced"}
                  </Badge>
                  {feed.publishedAt ? (
                    <Badge className="gap-1 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/20 text-[11px] border-0">
                      <CheckCircle2 className="h-3 w-3" /> Published
                    </Badge>
                  ) : (
                    <Badge variant="secondary" className="text-[11px]">
                      Draft
                    </Badge>
                  )}
                  {(feed.filterConfig?.langs?.length ?? 0) > 0 && (
                    <Badge variant="outline" className="font-mono text-[10px]">
                      {feed.filterConfig?.langs?.join(",")}
                    </Badge>
                  )}
                </div>

                <div className="grid grid-cols-3 gap-2 rounded-lg bg-muted/40 p-2.5 text-center text-xs">
                  <div>
                    <div className="font-mono font-bold tabular-nums">
                      {formatCompact(feed.postCount)}
                    </div>
                    <div className="text-[10px] text-muted-foreground">Total</div>
                  </div>
                  <div>
                    <div className="font-mono font-bold text-primary tabular-nums">
                      +{feed.postsLast1h ?? 0}
                    </div>
                    <div className="text-[10px] text-muted-foreground">Last 1h</div>
                  </div>
                  <div>
                    <div className="font-mono font-bold tabular-nums">
                      +{feed.postsLast24h ?? 0}
                    </div>
                    <div className="text-[10px] text-muted-foreground">Last 24h</div>
                  </div>
                </div>

                <div className="flex items-center justify-between pt-1">
                  <span className="flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
                    <Clock className="h-3 w-3" />
                    {timeAgo(feed.lastIndexedAt ?? feed.updatedAt)}
                  </span>
                  <div className="flex items-center gap-1">
                    <Button variant="ghost" size="icon" className="h-8 w-8" asChild>
                      <a
                        href={resolveApiUrl(`/api/feeds/${feed.id}/rss`)}
                        target="_blank"
                        rel="noreferrer"
                        title="RSS Feed"
                      >
                        <Rss className="h-3.5 w-3.5" />
                      </a>
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-destructive hover:text-destructive"
                      onClick={() => setDeleteTarget({ id: feed.id, displayName: feed.displayName })}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="sm" variant="secondary" asChild className="h-8 text-xs">
                      <Link href={`/feeds/${feed.id}`}>Studio</Link>
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      ) : (
        <Card>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                  <th className="p-3.5 font-medium">Feed</th>
                  <th className="p-3.5 font-medium">Ranking</th>
                  <th className="p-3.5 font-medium">Status</th>
                  <th className="p-3.5 font-medium text-right">Posts</th>
                  <th className="p-3.5 font-medium text-right">24h</th>
                  <th className="p-3.5 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((feed) => (
                  <tr key={feed.id} className="border-b border-border/50 last:border-0 hover:bg-muted/30">
                    <td className="p-3.5">
                      <Link href={`/feeds/${feed.id}`} className="font-medium hover:text-primary">
                        {feed.displayName}
                      </Link>
                      <div className="font-mono text-xs text-muted-foreground">/{feed.recordName}</div>
                    </td>
                    <td className="p-3.5 capitalize">{feed.rankingMode || "balanced"}</td>
                    <td className="p-3.5">
                      <Badge variant={feed.publishedAt ? "default" : "secondary"} className="text-[10px]">
                        {feed.publishedAt ? "Published" : "Draft"}
                      </Badge>
                    </td>
                    <td className="p-3.5 text-right font-mono tabular-nums">{formatCompact(feed.postCount)}</td>
                    <td className="p-3.5 text-right font-mono text-primary tabular-nums">
                      +{feed.postsLast24h ?? 0}
                    </td>
                    <td className="p-3.5 text-right space-x-2">
                      <Switch
                        checked={feed.isActive}
                        onCheckedChange={() => handleToggleActive(feed.id, feed.isActive)}
                      />
                      <Button size="sm" variant="outline" asChild>
                        <Link href={`/feeds/${feed.id}`}>Edit</Link>
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* Create Feed Wizard */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Flame className="h-5 w-5 text-primary" />
              Create Algorithmic Feed
            </DialogTitle>
            <DialogDescription>
              Define the feed slug, ranking model, keywords, and language filters. Everything stays lightweight under Jetstream.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateSubmit} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="feed-name">Display Name</Label>
                <Input
                  id="feed-name"
                  value={displayName}
                  onChange={(e) => handleNameChange(e.target.value)}
                  placeholder="AI Builders & Agents"
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="feed-slug">Record Slug (ATProto rkey)</Label>
                <Input
                  id="feed-slug"
                  value={recordName}
                  onChange={(e) => {
                    setSlugManual(true);
                    setRecordName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""));
                  }}
                  placeholder="ai-builders"
                  className="font-mono"
                  maxLength={30}
                  required
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="feed-desc">Description</Label>
              <Textarea
                id="feed-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Real-time posts about autonomous agents, MCP, open-weights LLMs, and Bluesky dev..."
                rows={2}
              />
            </div>

            <div className="space-y-2">
              <Label>Ranking Strategy</Label>
              <div className="grid gap-2 sm:grid-cols-2">
                {RANKING_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => setRankingMode(preset.id)}
                    className={cn(
                      "rounded-lg border p-2.5 text-left transition-all",
                      rankingMode === preset.id
                        ? "border-primary bg-primary/10 ring-1 ring-primary"
                        : "border-border hover:bg-muted/50",
                    )}
                  >
                    <div className="text-xs font-semibold">{preset.title}</div>
                    <div className="mt-0.5 text-[11px] text-muted-foreground">{preset.desc}</div>
                  </button>
                ))}
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="inc-kw">Include Keywords (comma-separated)</Label>
                <Input
                  id="inc-kw"
                  value={includeKeywordsRaw}
                  onChange={(e) => setIncludeKeywordsRaw(e.target.value)}
                  placeholder="mcp, atproto, typescript, agent"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="exc-kw">Exclude Keywords (spam / noise)</Label>
                <Input
                  id="exc-kw"
                  value={excludeKeywordsRaw}
                  onChange={(e) => setExcludeKeywordsRaw(e.target.value)}
                  placeholder="crypto, airdrop, nsfw"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label>Language Filter (leave unselected for all languages)</Label>
              <div className="flex flex-wrap gap-1.5">
                {COMMON_LANGS.map((lang) => {
                  const active = selectedLangs.includes(lang);
                  return (
                    <button
                      key={lang}
                      type="button"
                      onClick={() =>
                        setSelectedLangs((prev) =>
                          active ? prev.filter((l) => l !== lang) : [...prev, lang],
                        )
                      }
                      className={cn(
                        "rounded-full border px-2.5 py-1 font-mono text-xs transition-colors",
                        active
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-muted/40 text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {lang}
                    </button>
                  );
                })}
              </div>
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={creating} className="gap-1.5">
                {creating ? "Creating..." : "Create Feed & Open Studio"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation */}
      <BlueskyRadarModal
        open={radarOpen}
        onOpenChange={setRadarOpen}
        onAdoptTemplate={(preset) => {
          handleNameChange(preset.name);
          setDescription(preset.description ?? "");
          setIncludeKeywordsRaw(preset.keywords.join(", "));
          setCreateOpen(true);
        }}
      />

      <AlertDialog open={Boolean(deleteTarget)} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleteTarget?.displayName}”?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the feed configuration, keywords, and precomputed rankings from FeedForge. Any published record on Bluesky remains until explicitly replaced.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleConfirmDelete}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete Feed
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
