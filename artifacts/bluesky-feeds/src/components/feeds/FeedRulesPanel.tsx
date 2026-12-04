import { useState } from "react";
import { toast } from "sonner";
import { Download, Filter, Loader2, ShieldBan, Sparkles, UserCheck } from "lucide-react";
import type { FeedFilterConfig } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { apiJson } from "@/lib/auth";
import { cn } from "@/lib/utils";

const RANKING_OPTIONS = [
  { id: "balanced", label: "Balanced Quality", desc: "Likes, author trust, interaction weights & decay" },
  { id: "velocity", label: "Rising Velocity", desc: "Strongest recent engagement surge per minute" },
  { id: "chronological", label: "Chronological", desc: "Pure reverse-chronological live firehose" },
  { id: "curated", label: "Curated Editorial", desc: "Prioritizes author scores & list allowlists" },
] as const;

const MEDIA_OPTIONS = [
  { id: "all", label: "All Formats" },
  { id: "images", label: "Images Only" },
  { id: "video", label: "Video Only" },
  { id: "links", label: "External Links" },
  { id: "alt_text", label: "Alt-Text Verified" },
] as const;

const LANG_PRESETS = ["en", "es", "ja", "fr", "de", "pt", "ko", "zh"];

interface FeedRulesPanelProps {
  feedId: number;
  rankingMode: string;
  filterConfig: FeedFilterConfig;
  saving: boolean;
  onSave: (nextMode: string, nextConfig: FeedFilterConfig) => Promise<void>;
  onSyncedList: () => void;
}

export default function FeedRulesPanel({
  feedId,
  rankingMode: initialMode,
  filterConfig: initialConfig,
  saving,
  onSave,
  onSyncedList,
}: FeedRulesPanelProps) {
  const [mode, setMode] = useState(initialMode || "balanced");
  const [matchMode, setMatchMode] = useState<"any" | "all">(
    initialConfig.matchMode === "all" ? "all" : "any",
  );
  const [mediaOnly, setMediaOnly] = useState(initialConfig.mediaOnly || "all");
  const [excludeReplies, setExcludeReplies] = useState(Boolean(initialConfig.excludeReplies));
  const [minChars, setMinChars] = useState(initialConfig.minChars ?? 20);
  const [minLikes, setMinLikes] = useState(initialConfig.minLikes ?? 0);
  const [minAuthorScore, setMinAuthorScore] = useState(initialConfig.minAuthorScore ?? 0);
  const [langs, setLangs] = useState<string[]>(initialConfig.langs ?? []);
  const [allowedAuthorsText, setAllowedAuthorsText] = useState(
    (initialConfig.allowedAuthors ?? []).join("\n"),
  );
  const [blockedAuthorsText, setBlockedAuthorsText] = useState(
    (initialConfig.blockedAuthors ?? []).join("\n"),
  );
  const [excludeText, setExcludeText] = useState(
    (initialConfig.excludeKeywords ?? []).join(", "),
  );

  // Bluesky List / Starter Pack import
  const [listUri, setListUri] = useState("");
  const [syncingList, setSyncingList] = useState(false);

  async function handleSaveClick() {
    const parseLines = (raw: string) =>
      [...new Set(raw.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean))];
    await onSave(mode, {
      ...initialConfig,
      matchMode,
      mediaOnly: mediaOnly as FeedFilterConfig["mediaOnly"],
      excludeReplies,
      minChars: Math.max(0, Number(minChars) || 0),
      minLikes: Math.max(0, Number(minLikes) || 0),
      minAuthorScore: Math.max(0, Number(minAuthorScore) || 0),
      langs,
      excludeKeywords: parseLines(excludeText).map((s) => s.toLowerCase()),
      allowedAuthors: parseLines(allowedAuthorsText),
      blockedAuthors: parseLines(blockedAuthorsText),
    });
  }

  async function handleSyncList(syncMode: "merge" | "replace") {
    if (!listUri.trim().startsWith("at://")) {
      toast.error("Paste an at:// Bluesky List or Starter Pack URI");
      return;
    }
    setSyncingList(true);
    try {
      const res = await apiJson<{ ok: boolean; addedCount: number; totalAllowedAuthors: number }>(
        `/api/feeds/${feedId}/sync-list`,
        {
          method: "POST",
          body: JSON.stringify({ listUri: listUri.trim(), mode: syncMode }),
        },
      );
      toast.success(
        `Synced ${res.addedCount} authors (${res.totalAllowedAuthors} total in allowlist)`,
      );
      setListUri("");
      onSyncedList();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to import list members");
    } finally {
      setSyncingList(false);
    }
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Sparkles className="h-4 w-4 text-primary" />
            Ranking Algorithm Preset
          </CardTitle>
          <CardDescription>
            Controls how `getFeedSkeleton` and background pre-ranking sort matching posts.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-2.5 sm:grid-cols-2">
          {RANKING_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setMode(opt.id)}
              className={cn(
                "rounded-xl border p-3 text-left transition-all",
                mode === opt.id
                  ? "border-primary bg-primary/10 ring-1 ring-primary"
                  : "border-border hover:bg-muted/40",
              )}
            >
              <div className="text-sm font-semibold">{opt.label}</div>
              <div className="mt-0.5 text-xs text-muted-foreground">{opt.desc}</div>
            </button>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Filter className="h-4 w-4 text-primary" />
            Jetstream Content &amp; Quality Gates
          </CardTitle>
          <CardDescription>
            Applied directly in zero-allocation Jetstream filtering &amp; ranking passes.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>Keyword Match Logic</Label>
              <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-border p-1 bg-muted/30">
                {(["any", "all"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setMatchMode(m)}
                    className={cn(
                      "rounded-md py-1.5 text-xs font-medium transition-colors",
                      matchMode === m ? "bg-card shadow-xs text-foreground" : "text-muted-foreground",
                    )}
                  >
                    {m === "any" ? "Match ANY keyword" : "Require ALL keywords"}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <Label>Media Requirement</Label>
              <div className="flex flex-wrap gap-1.5">
                {MEDIA_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setMediaOnly(opt.id)}
                    className={cn(
                      "rounded-full border px-2.5 py-1 text-xs transition-colors",
                      mediaOnly === opt.id
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="min-chars">Min Post Chars</Label>
              <Input
                id="min-chars"
                type="number"
                min={0}
                value={minChars}
                onChange={(e) => setMinChars(Number(e.target.value))}
                className="font-mono"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="min-likes">Min Likes Threshold</Label>
              <Input
                id="min-likes"
                type="number"
                min={0}
                value={minLikes}
                onChange={(e) => setMinLikes(Number(e.target.value))}
                className="font-mono"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="min-author">Min Author Score</Label>
              <Input
                id="min-author"
                type="number"
                min={0}
                value={minAuthorScore}
                onChange={(e) => setMinAuthorScore(Number(e.target.value))}
                className="font-mono"
              />
            </div>
          </div>

          <div className="flex items-center justify-between rounded-lg border border-border/70 bg-muted/25 px-3.5 py-2.5">
            <div>
              <div className="text-sm font-medium">Exclude Reply Posts</div>
              <div className="text-xs text-muted-foreground">
                Keep only standalone root posts and quote-posts cleanly in the stream
              </div>
            </div>
            <Switch checked={excludeReplies} onCheckedChange={setExcludeReplies} />
          </div>

          <div className="space-y-1.5">
            <Label>Allowed Languages (empty = all)</Label>
            <div className="flex flex-wrap gap-1.5">
              {LANG_PRESETS.map((l) => {
                const active = langs.includes(l);
                return (
                  <button
                    key={l}
                    type="button"
                    onClick={() =>
                      setLangs((prev) => (active ? prev.filter((x) => x !== l) : [...prev, l]))
                    }
                    className={cn(
                      "rounded-full border px-2.5 py-1 font-mono text-xs transition-colors",
                      active
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {l}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="exc-kw">Negative / Exclude Keywords (comma-separated)</Label>
            <Input
              id="exc-kw"
              value={excludeText}
              onChange={(e) => setExcludeText(e.target.value)}
              placeholder="giveaway, spam, airdrop, promotion"
            />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <UserCheck className="h-4 w-4 text-primary" />
            Curated Authors, Starter Packs &amp; Blocklist
          </CardTitle>
          <CardDescription>
            Allowlisted DIDs bypass keyword matching so you can build community or Starter Pack feeds.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="rounded-xl border border-primary/25 bg-primary/5 p-3 space-y-2.5">
            <Label htmlFor="list-sync-uri" className="text-xs font-semibold">
              Import Members from Bluesky Starter Pack or List
            </Label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                id="list-sync-uri"
                value={listUri}
                onChange={(e) => setListUri(e.target.value)}
                placeholder="at://did:plc:.../app.bsky.graph.starterpack/..."
                className="font-mono text-xs bg-background"
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={syncingList}
                onClick={() => handleSyncList("merge")}
                className="gap-1.5 shrink-0"
              >
                {syncingList ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                Merge Members
              </Button>
            </div>
            {(initialConfig.sourceLists?.length ?? 0) > 0 && (
              <div className="flex flex-wrap gap-1">
                {initialConfig.sourceLists!.map((u) => (
                  <Badge key={u} variant="outline" className="font-mono text-[10px]">
                    {u.slice(0, 32)}...
                  </Badge>
                ))}
              </div>
            )}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="allow-dids" className="flex items-center gap-1.5">
                <UserCheck className="h-3.5 w-3.5 text-emerald-500" />
                Allowlist Author DIDs
              </Label>
              <textarea
                id="allow-dids"
                rows={4}
                value={allowedAuthorsText}
                onChange={(e) => setAllowedAuthorsText(e.target.value)}
                placeholder="did:plc:... (one per line)"
                className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="block-dids" className="flex items-center gap-1.5">
                <ShieldBan className="h-3.5 w-3.5 text-rose-500" />
                Blocked Author DIDs
              </Label>
              <textarea
                id="block-dids"
                rows={4}
                value={blockedAuthorsText}
                onChange={(e) => setBlockedAuthorsText(e.target.value)}
                placeholder="did:plc:... (one per line)"
                className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
            </div>
          </div>

          <div className="flex justify-end">
            <Button onClick={handleSaveClick} disabled={saving} className="gap-2">
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              Save Rules &amp; Ranking Mode
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
