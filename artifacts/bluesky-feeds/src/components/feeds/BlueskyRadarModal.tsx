import { useState } from "react";
import {
  getGetBlueskyTrendsQueryKey,
  getInspectBlueskyFeedQueryKey,
  useGetBlueskyTrends,
  useInspectBlueskyFeed,
} from "@workspace/api-client-react";
import { Flame, Loader2, Search, Sparkles, TrendingUp, Zap } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { formatCompact } from "@/lib/format";

interface BlueskyRadarModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdoptTemplate: (preset: { name: string; keywords: string[]; description?: string }) => void;
}

export default function BlueskyRadarModal({
  open,
  onOpenChange,
  onAdoptTemplate,
}: BlueskyRadarModalProps) {
  const { data: trends, isLoading } = useGetBlueskyTrends(
    { limit: 16 },
    { query: { queryKey: getGetBlueskyTrendsQueryKey({ limit: 16 }), enabled: open } },
  );
  const [inspectUri, setInspectUri] = useState("");
  const { data: inspected, isFetching: inspecting } = useInspectBlueskyFeed(
    { uri: inspectUri },
    {
      query: {
        queryKey: getInspectBlueskyFeedQueryKey({ uri: inspectUri }),
        enabled: inspectUri.startsWith("at://"),
      },
    },
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <TrendingUp className="h-5 w-5 text-primary" />
            Bluesky Trends &amp; Feed Radar
          </DialogTitle>
          <DialogDescription>
            Inspect trending Bluesky topics and top community feeds, then 1-click clone keywords into a custom FeedForge algorithm.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          {/* Trending Topics */}
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              <Flame className="h-3.5 w-3.5 text-amber-500" />
              Trending Now on Bluesky
            </div>
            {isLoading ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground py-3">
                <Loader2 className="h-4 w-4 animate-spin" /> Loading live Bluesky pulse...
              </div>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {(trends?.topics ?? []).slice(0, 8).map((t) => (
                  <div
                    key={t.topic}
                    className="flex items-start justify-between gap-2 rounded-xl border border-border/70 bg-muted/20 p-2.5 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-foreground truncate">{t.topic}</div>
                      {t.description && (
                        <div className="mt-0.5 text-[11px] text-muted-foreground line-clamp-2">
                          {t.description}
                        </div>
                      )}
                    </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      className="h-7 shrink-0 text-[11px] gap-1"
                      onClick={() => {
                        const words = (t.topic ?? "")
                          .toLowerCase()
                          .split(/\s+/)
                          .filter((w) => w.length >= 3)
                          .slice(0, 4);
                        onAdoptTemplate({
                          name: t.topic ?? "Trending Topic",
                          keywords: words.length > 0 ? words : [t.topic ?? "trending"],
                          description: t.description,
                        });
                        onOpenChange(false);
                      }}
                    >
                      <Zap className="h-3 w-3" /> Track
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Inspect Any Custom Feed URI */}
          <div className="space-y-2 rounded-xl border border-border/70 p-3 bg-card">
            <div className="text-xs font-semibold flex items-center gap-1.5">
              <Search className="h-3.5 w-3.5 text-primary" />
              Inspect Any Public Feed (`at://...`)
            </div>
            <div className="flex gap-2">
              <Input
                value={inspectUri}
                onChange={(e) => setInspectUri(e.target.value)}
                placeholder="Paste at://did:plc:.../app.bsky.feed.generator/... or click Inspect below"
                className="font-mono text-xs"
              />
            </div>

            {inspecting && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground py-2">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Analyzing recent feed posts...
              </div>
            )}

            {inspected?.feed && (
              <div className="mt-3 space-y-2.5 rounded-lg border border-primary/25 bg-primary/5 p-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold text-foreground">
                      {inspected.feed.displayName}{" "}
                      <span className="font-normal text-muted-foreground">
                        by @{inspected.feed.creatorHandle}
                      </span>
                    </div>
                    <p className="text-[11px] text-muted-foreground line-clamp-2">
                      {inspected.feed.description}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    className="gap-1.5 shrink-0"
                    onClick={() => {
                      onAdoptTemplate({
                        name: inspected.feed?.displayName ?? "Cloned Feed",
                        keywords: inspected.suggestedKeywords ?? [],
                        description: inspected.feed?.description ?? undefined,
                      });
                      onOpenChange(false);
                    }}
                  >
                    <Sparkles className="h-3.5 w-3.5" /> Clone Keywords
                  </Button>
                </div>
                {inspected.suggestedKeywords && inspected.suggestedKeywords.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {inspected.suggestedKeywords.map((kw) => (
                      <Badge key={kw} variant="secondary" className="font-mono text-[10px]">
                        {kw}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Popular Feeds Directory */}
          <div className="space-y-2">
            <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Top Popular Bluesky Feed Generators
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {(trends?.popularFeeds ?? []).slice(0, 10).map((f) => (
                <div
                  key={f.uri}
                  className="flex items-center justify-between gap-2 rounded-xl border border-border/70 p-2.5 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-semibold truncate">{f.displayName}</div>
                    <div className="text-[11px] text-muted-foreground truncate">
                      @{f.creatorHandle} · {formatCompact(f.likeCount ?? 0)} likes
                    </div>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 shrink-0 text-[11px]"
                    onClick={() => setInspectUri(f.uri ?? "")}
                  >
                    Inspect
                  </Button>
                </div>
              ))}
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
