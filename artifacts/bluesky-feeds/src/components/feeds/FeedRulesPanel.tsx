import { useState } from "react";
import { toast } from "sonner";
import {
  Download,
  Filter,
  Globe,
  Loader2,
  Pin,
  Regex,
  ShieldBan,
  SlidersHorizontal,
  Sparkles,
  UserCheck,
} from "lucide-react";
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
  { id: "gravity", label: "Gravity Viral", desc: "HackerNews-style engagement divided by (age + 2)^G" },
  { id: "discussion", label: "Deep Discussion", desc: "Boosts replies, quote posts & substantive long-form" },
  { id: "curated", label: "Curated Editorial", desc: "Prioritizes author scores & list allowlists" },
  { id: "chronological", label: "Chronological", desc: "Pure reverse-chronological live firehose" },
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
  const [threadsOnly, setThreadsOnly] = useState(Boolean(initialConfig.threadsOnly));
  const [minChars, setMinChars] = useState(initialConfig.minChars ?? 20);
  const [minWords, setMinWords] = useState(initialConfig.minWords ?? 0);
  const [maxHashtags, setMaxHashtags] = useState(initialConfig.maxHashtags ?? 8);
  const [minLikes, setMinLikes] = useState(initialConfig.minLikes ?? 0);
  const [minAuthorScore, setMinAuthorScore] = useState(initialConfig.minAuthorScore ?? 0);
  const [maxPostsPerAuthor, setMaxPostsPerAuthor] = useState(initialConfig.maxPostsPerAuthor ?? 2);
  const [gravity, setGravity] = useState(initialConfig.gravity ?? 1.5);
  const [weights, setWeights] = useState({
    likes: initialConfig.weights?.likes ?? 1.0,
    reposts: initialConfig.weights?.reposts ?? 2.0,
    replies: initialConfig.weights?.replies ?? 2.4,
    quotes: initialConfig.weights?.quotes ?? 2.8,
    author: initialConfig.weights?.author ?? 1.0,
  });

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
  const [regexText, setRegexText] = useState(
    (initialConfig.regexPatterns ?? []).join("\n"),
  );
  const [includeDomainsText, setIncludeDomainsText] = useState(
    (initialConfig.includeDomains ?? []).join(", "),
  );
  const [excludeDomainsText, setExcludeDomainsText] = useState(
    (initialConfig.excludeDomains ?? []).join(", "),
  );
  const [pinnedUrisText, setPinnedUrisText] = useState(
    (initialConfig.pinnedPostUris ?? []).join("\n"),
  );

  // Bluesky List / Starter Pack import
  const [listUri, setListUri] = useState("");
  const [syncingList, setSyncingList] = useState(false);

  async function handleSaveClick() {
    const parseLines = (raw: string) =>
      [...new Set(raw.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean))];
    const parseRegexLines = (raw: string) =>
      [...new Set(raw.split(/\n+/).map((s) => s.trim()).filter(Boolean))];
    await onSave(mode, {
      ...initialConfig,
      matchMode,
      mediaOnly: mediaOnly as FeedFilterConfig["mediaOnly"],
      excludeReplies,
      threadsOnly,
      minChars: Math.max(0, Number(minChars) || 0),
      minWords: Math.max(0, Number(minWords) || 0),
      maxHashtags: Math.max(0, Number(maxHashtags) || 0),
      minLikes: Math.max(0, Number(minLikes) || 0),
      minAuthorScore: Math.max(0, Number(minAuthorScore) || 0),
      maxPostsPerAuthor: Math.max(0, Number(maxPostsPerAuthor) || 0),
      gravity: Math.min(3.5, Math.max(0.5, Number(gravity) || 1.5)),
      weights: {
        likes: Number(weights.likes) || 1,
        reposts: Number(weights.reposts) || 2,
        replies: Number(weights.replies) || 2.4,
        quotes: Number(weights.quotes) || 2.8,
        author: Number(weights.author) || 1,
      },
      langs,
      excludeKeywords: parseLines(excludeText).map((s) => s.toLowerCase()),
      regexPatterns: parseRegexLines(regexText),
      includeDomains: parseLines(includeDomainsText).map((s) => s.toLowerCase()),
      excludeDomains: parseLines(excludeDomainsText).map((s) => s.toLowerCase()),
      allowedAuthors: parseLines(allowedAuthorsText),
      blockedAuthors: parseLines(blockedAuthorsText),
      pinnedPostUris: parseRegexLines(pinnedUrisText).slice(0, 3),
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
            Ranking Algorithm Preset &amp; Weights
          </CardTitle>
          <CardDescription>
            Controls how `getFeedSkeleton` and background pre-ranking sort matching posts, with per-author diversity caps and duplicate suppression.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-2.5 sm:grid-cols-2">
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
          </div>

          <div className="rounded-xl border border-border/70 bg-muted/20 p-3.5 space-y-3">
            <div className="flex items-center gap-2 text-xs font-semibold">
              <SlidersHorizontal className="h-3.5 w-3.5 text-primary" />
              Signal Multipliers &amp; Diversity Controls
            </div>
            <div className="grid gap-3 grid-cols-2 sm:grid-cols-4">
              <div className="space-y-1">
                <Label className="text-[11px]">Gravity (G)</Label>
                <Input
                  type="number"
                  step={0.1}
                  min={0.5}
                  max={3.5}
                  value={gravity}
                  onChange={(e) => setGravity(Number(e.target.value))}
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px]">Max / Author (0=off)</Label>
                <Input
                  type="number"
                  min={0}
                  max={20}
                  value={maxPostsPerAuthor}
                  onChange={(e) => setMaxPostsPerAuthor(Number(e.target.value))}
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px]">Likes Weight</Label>
                <Input
                  type="number"
                  step={0.2}
                  min={0}
                  value={weights.likes}
                  onChange={(e) => setWeights((w) => ({ ...w, likes: Number(e.target.value) }))}
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px]">Repost Weight</Label>
                <Input
                  type="number"
                  step={0.2}
                  min={0}
                  value={weights.reposts}
                  onChange={(e) => setWeights((w) => ({ ...w, reposts: Number(e.target.value) }))}
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px]">Reply Weight</Label>
                <Input
                  type="number"
                  step={0.2}
                  min={0}
                  value={weights.replies}
                  onChange={(e) => setWeights((w) => ({ ...w, replies: Number(e.target.value) }))}
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px]">Quote Weight</Label>
                <Input
                  type="number"
                  step={0.2}
                  min={0}
                  value={weights.quotes}
                  onChange={(e) => setWeights((w) => ({ ...w, quotes: Number(e.target.value) }))}
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px]">Author Score Mult</Label>
                <Input
                  type="number"
                  step={0.2}
                  min={0}
                  value={weights.author}
                  onChange={(e) => setWeights((w) => ({ ...w, author: Number(e.target.value) }))}
                  className="h-8 font-mono text-xs"
                />
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Filter className="h-4 w-4 text-primary" />
            Jetstream Content, Regex &amp; Domain Gates
          </CardTitle>
          <CardDescription>
            Applied directly during live Jetstream matching, regex checks, and spam filtering.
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

          <div className="grid gap-3 sm:grid-cols-5">
            <div className="space-y-1.5">
              <Label htmlFor="min-chars" className="text-xs">Min Chars</Label>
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
              <Label htmlFor="min-words" className="text-xs">Min Words</Label>
              <Input
                id="min-words"
                type="number"
                min={0}
                value={minWords}
                onChange={(e) => setMinWords(Number(e.target.value))}
                className="font-mono"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="max-tags" className="text-xs">Max Hashtags</Label>
              <Input
                id="max-tags"
                type="number"
                min={0}
                value={maxHashtags}
                onChange={(e) => setMaxHashtags(Number(e.target.value))}
                className="font-mono"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="min-likes" className="text-xs">Min Likes</Label>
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
              <Label htmlFor="min-author" className="text-xs">Min Author Score</Label>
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

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex items-center justify-between rounded-lg border border-border/70 bg-muted/25 px-3.5 py-2.5">
              <div>
                <div className="text-sm font-medium">Exclude Reply Posts</div>
                <div className="text-xs text-muted-foreground">
                  Keep only root posts and quote-posts
                </div>
              </div>
              <Switch checked={excludeReplies} onCheckedChange={setExcludeReplies} />
            </div>

            <div className="flex items-center justify-between rounded-lg border border-border/70 bg-muted/25 px-3.5 py-2.5">
              <div>
                <div className="text-sm font-medium">Threads / Long-form Focus</div>
                <div className="text-xs text-muted-foreground">
                  Prefer multi-post threads &amp; deep replies
                </div>
              </div>
              <Switch checked={threadsOnly} onCheckedChange={setThreadsOnly} />
            </div>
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

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="inc-domains" className="flex items-center gap-1.5 text-xs">
                <Globe className="h-3.5 w-3.5 text-sky-500" />
                Required Link Domains (comma-separated)
              </Label>
              <Input
                id="inc-domains"
                value={includeDomainsText}
                onChange={(e) => setIncludeDomainsText(e.target.value)}
                placeholder="github.com, arxiv.org"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="exc-domains" className="flex items-center gap-1.5 text-xs">
                <ShieldBan className="h-3.5 w-3.5 text-rose-500" />
                Blocked Link Domains
              </Label>
              <Input
                id="exc-domains"
                value={excludeDomainsText}
                onChange={(e) => setExcludeDomainsText(e.target.value)}
                placeholder="spam.example, bit.ly"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="exc-kw">Negative / Exclude Keywords (comma-separated)</Label>
              <Input
                id="exc-kw"
                value={excludeText}
                onChange={(e) => setExcludeText(e.target.value)}
                placeholder="giveaway, spam, airdrop, promotion"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="regex-pat" className="flex items-center gap-1.5">
                <Regex className="h-3.5 w-3.5 text-primary" />
                Regex Rules (one pattern per line, optional)
              </Label>
              <textarea
                id="regex-pat"
                rows={2}
                value={regexText}
                onChange={(e) => setRegexText(e.target.value)}
                placeholder="^(release|launched)\s+v\d+"
                className="w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <UserCheck className="h-4 w-4 text-primary" />
            Curated Authors, Pinned Posts &amp; Blocklist
          </CardTitle>
          <CardDescription>
            Allowlisted DIDs bypass keyword matching so you can build community or Starter Pack feeds. Pinned URIs stay anchored on page 1.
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

          <div className="space-y-1.5">
            <Label htmlFor="pinned-uris" className="flex items-center gap-1.5 text-xs">
              <Pin className="h-3.5 w-3.5 text-amber-500" />
              Pinned Post URIs (up to 3 `at://...` URIs shown at top of page 1)
            </Label>
            <textarea
              id="pinned-uris"
              rows={2}
              value={pinnedUrisText}
              onChange={(e) => setPinnedUrisText(e.target.value)}
              placeholder="at://did:plc:.../app.bsky.feed.post/..."
              className="w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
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
