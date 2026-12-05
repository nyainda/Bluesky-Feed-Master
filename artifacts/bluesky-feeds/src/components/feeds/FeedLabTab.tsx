import { useState } from "react";
import {
  getExplainFeedRankingsQueryKey,
  useExplainFeedRankings,
  useSimulateFeed,
  type ExplainedPost,
  type FeedFilterConfig,
} from "@workspace/api-client-react";
import { toast } from "sonner";
import { FlaskConical, Loader2, Play, Sparkles, TrendingUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { timeAgo } from "@/lib/format";

interface FeedLabTabProps {
  feedId: number;
  currentMode: string;
  currentConfig: FeedFilterConfig;
}

function FactorBadges({ breakdown }: { breakdown?: Record<string, unknown> }) {
  if (!breakdown) return null;
  const entries = Object.entries(breakdown).filter(([, v]) => typeof v === "number" && v !== 0);
  if (entries.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {entries.map(([key, val]) => {
        const num = Number(val);
        const negative = num < 0 || key.toLowerCase().includes("penalty");
        return (
          <Badge
            key={key}
            variant="outline"
            className={`font-mono text-[10px] ${
              negative
                ? "border-rose-500/30 bg-rose-500/10 text-rose-500"
                : "border-emerald-500/30 bg-emerald-500/10 text-emerald-500"
            }`}
          >
            {key}: {num > 0 && !negative ? `+${num.toFixed(2)}` : num.toFixed(2)}
          </Badge>
        );
      })}
    </div>
  );
}

export default function FeedLabTab({ feedId, currentMode, currentConfig }: FeedLabTabProps) {
  const [simMode, setSimMode] = useState(currentMode || "balanced");
  const [gravity, setGravity] = useState(currentConfig.gravity ?? 1.5);
  const [maxPostsPerAuthor, setMaxPostsPerAuthor] = useState(currentConfig.maxPostsPerAuthor ?? 2);
  const [simResults, setSimResults] = useState<ExplainedPost[] | null>(null);

  const simulateMut = useSimulateFeed();
  const { data: explainData, isFetching: loadingExplain, refetch: refetchExplain } =
    useExplainFeedRankings(feedId, {
      query: { queryKey: getExplainFeedRankingsQueryKey(feedId), enabled: feedId > 0 },
    });

  async function runSimulation() {
    try {
      const res = await simulateMut.mutateAsync({
        id: feedId,
        data: {
          rankingMode: simMode,
          filterConfig: {
            ...currentConfig,
            gravity: Number(gravity) || 1.5,
            maxPostsPerAuthor: Math.max(0, Number(maxPostsPerAuthor) || 0),
          },
          limit: 15,
        },
      });
      setSimResults(res.posts ?? []);
      toast.success(`Simulated ${res.posts?.length ?? 0} ranked posts across ${res.candidateCount ?? 0} candidates`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Simulation failed");
    }
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <FlaskConical className="h-4 w-4 text-primary" />
            Algorithm Dry-Run Simulator (Zero D1 Writes)
          </CardTitle>
          <CardDescription>
            Test ranking modes, gravity decay, and author diversity caps live against the last 72h of indexed posts before saving changes.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-4 items-end">
            <div className="space-y-1.5">
              <Label className="text-xs">Mode</Label>
              <select
                value={simMode}
                onChange={(e) => setSimMode(e.target.value)}
                className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs"
              >
                <option value="balanced">Balanced Quality</option>
                <option value="velocity">Rising Velocity</option>
                <option value="gravity">Gravity Viral</option>
                <option value="discussion">Deep Discussion</option>
                <option value="curated">Curated Editorial</option>
                <option value="chronological">Chronological</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Gravity Decay (G)</Label>
              <Input
                type="number"
                step={0.1}
                min={0.5}
                max={3.5}
                value={gravity}
                onChange={(e) => setGravity(Number(e.target.value))}
                className="h-9 font-mono text-xs"
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Max Posts / Author</Label>
              <Input
                type="number"
                min={0}
                max={20}
                value={maxPostsPerAuthor}
                onChange={(e) => setMaxPostsPerAuthor(Number(e.target.value))}
                className="h-9 font-mono text-xs"
              />
            </div>
            <Button onClick={runSimulation} disabled={simulateMut.isPending} className="h-9 gap-1.5">
              {simulateMut.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              Run Simulation
            </Button>
          </div>

          {simResults && (
            <div className="space-y-2.5 pt-2">
              {simResults.length === 0 ? (
                <p className="text-xs text-muted-foreground py-4 text-center">
                  No indexed posts matched these simulation constraints in the last 72h.
                </p>
              ) : (
                simResults.map((p) => (
                  <div
                    key={p.uri}
                    className="rounded-xl border border-border/70 bg-muted/20 p-3 text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-semibold text-primary">
                        #{p.rank} · Score {p.finalScore?.toFixed(2)}
                      </span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {p.likes ?? 0}❤ · {p.reposts ?? 0}🔁 · {p.replies ?? 0}💬 ·{" "}
                        {p.indexedAt ? timeAgo(p.indexedAt) : ""}
                      </span>
                    </div>
                    <p className="text-foreground line-clamp-2">{p.text}</p>
                    <FactorBadges breakdown={p.breakdown as Record<string, unknown>} />
                  </div>
                ))
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3 flex flex-row items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <TrendingUp className="h-4 w-4 text-primary" />
              Live Persisted Rank Breakdown
            </CardTitle>
            <CardDescription>
              Exact scoring factors currently powering `app.bsky.feed.getFeedSkeleton` ({explainData?.rankingMode ?? currentMode}).
            </CardDescription>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => refetchExplain()}
            disabled={loadingExplain}
            className="gap-1.5"
          >
            {loadingExplain ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
            Refresh
          </Button>
        </CardHeader>
        <CardContent className="space-y-2.5">
          {!explainData?.posts || explainData.posts.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
              Pre-computed rankings haven&apos;t populated yet — wait for the next `content_ranking` cron tick or trigger a full index.
            </div>
          ) : (
            explainData.posts.slice(0, 12).map((p) => (
              <div
                key={p.uri}
                className="rounded-xl border border-border/70 bg-card p-3 text-xs space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-semibold text-foreground">
                    Rank #{p.rank} · {p.finalScore?.toFixed(2)} pts
                  </span>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {p.likes ?? 0} likes · {p.reposts ?? 0} reposts · {p.replies ?? 0} replies
                  </span>
                </div>
                <p className="text-muted-foreground line-clamp-2">{p.text}</p>
                <FactorBadges breakdown={p.breakdown as Record<string, unknown>} />
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}
