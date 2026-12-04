import { useState } from "react";
import { toast } from "sonner";
import { useGetFeedPosts } from "@workspace/api-client-react";
import {
  ExternalLink,
  Heart,
  Image as ImageIcon,
  RefreshCw,
  Repeat2,
  Search,
  Sparkles,
  Video,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { apiJson } from "@/lib/auth";
import { atUriToBskyPostUrl, timeAgo } from "@/lib/format";
import { cn } from "@/lib/utils";

interface FeedPreviewPaneProps {
  feedId: number;
  displayName: string;
  recordName: string;
}

export default function FeedPreviewPane({
  feedId,
  displayName,
  recordName,
}: FeedPreviewPaneProps) {
  const [mode, setMode] = useState<"ranked" | "recent">("ranked");
  const [search, setSearch] = useState("");
  const [likingUri, setLikingUri] = useState<string | null>(null);
  const [repostingUri, setRepostingUri] = useState<string | null>(null);

  const { data, isLoading, isFetching, refetch } = useGetFeedPosts(feedId, {
    limit: 30,
    mode,
    search: search.trim() || undefined,
  });

  async function handleLike(uri: string, cid: string) {
    setLikingUri(uri);
    try {
      await apiJson("/api/bluesky/like", {
        method: "POST",
        body: JSON.stringify({ uri, cid }),
      });
      toast.success("Post liked");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to like post");
    } finally {
      setLikingUri(null);
    }
  }

  async function handleRepost(uri: string, cid: string) {
    setRepostingUri(uri);
    try {
      await apiJson("/api/bluesky/repost", {
        method: "POST",
        body: JSON.stringify({ uri, cid }),
      });
      toast.success("Post reposted");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to repost");
    } finally {
      setRepostingUri(null);
    }
  }

  const posts = data?.posts ?? [];

  return (
    <Card className="sticky top-20 flex flex-col max-h-[calc(100vh-6.5rem)]">
      <CardHeader className="border-b border-border/60 pb-3 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-1.5 text-base truncate">
              <Sparkles className="h-4 w-4 text-primary shrink-0" />
              Live Bluesky Preview
            </CardTitle>
            <CardDescription className="truncate font-mono text-[11px]">
              /{recordName} • {(data?.total ?? posts.length).toLocaleString()} indexed
            </CardDescription>
          </div>
          <Button
            variant="outline"
            size="icon"
            className="h-8 w-8 shrink-0"
            onClick={() => refetch()}
            disabled={isFetching}
            aria-label="Refresh feed preview"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", isFetching && "animate-spin")} />
          </Button>
        </div>

        <div className="flex items-center gap-2">
          <div className="grid grid-cols-2 rounded-lg border border-border bg-muted/40 p-0.5 text-xs flex-1">
            {(["ranked", "recent"] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                className={cn(
                  "rounded-md py-1 capitalize transition-colors",
                  mode === m ? "bg-card text-foreground font-medium shadow-xs" : "text-muted-foreground",
                )}
              >
                {m === "ranked" ? "XRPC Ranked" : "Chronological"}
              </button>
            ))}
          </div>
        </div>

        <div className="relative">
          <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={`Search in ${displayName}...`}
            className="h-8 pl-8 text-xs"
          />
        </div>
      </CardHeader>

      <CardContent className="flex-1 overflow-y-auto p-3 space-y-2.5">
        {isLoading ? (
          <div className="space-y-2.5">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="h-24 rounded-xl bg-muted/40 animate-pulse" />
            ))}
          </div>
        ) : posts.length === 0 ? (
          <div className="py-12 text-center text-xs text-muted-foreground">
            No matching posts in this view yet. Add keywords or trigger an index pass.
          </div>
        ) : (
          posts.map((post, idx) => {
            const bskyUrl = atUriToBskyPostUrl(post.uri, post.author);
            return (
              <div
                key={post.uri}
                className="rounded-xl border border-border/70 bg-background/60 p-3 text-xs space-y-2 transition-colors hover:border-primary/30"
              >
                <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <div className="flex items-center gap-1.5 min-w-0">
                    {mode === "ranked" && (
                      <Badge variant="outline" className="font-mono text-[10px] px-1.5 py-0">
                        #{post.rank ?? idx + 1}
                      </Badge>
                    )}
                    <span className="font-mono truncate">{post.author.slice(0, 22)}...</span>
                  </div>
                  <span className="shrink-0 font-mono">{timeAgo(post.indexedAt)}</span>
                </div>

                <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-foreground">
                  {post.text}
                </p>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-muted-foreground">
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      onClick={() => handleLike(post.uri, post.cid)}
                      disabled={likingUri === post.uri}
                      className="flex items-center gap-1 hover:text-rose-500 transition-colors font-mono"
                    >
                      <Heart className="h-3.5 w-3.5" /> {post.likes}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRepost(post.uri, post.cid)}
                      disabled={repostingUri === post.uri}
                      className="flex items-center gap-1 hover:text-emerald-500 transition-colors font-mono"
                    >
                      <Repeat2 className="h-3.5 w-3.5" /> {post.reposts}
                    </button>
                    {Boolean(post.hasMedia && (post.hasMedia & 1) !== 0) && (
                      <ImageIcon className="h-3.5 w-3.5 text-sky-500" />
                    )}
                    {Boolean(post.hasMedia && (post.hasMedia & 2) !== 0) && (
                      <Video className="h-3.5 w-3.5 text-violet-500" />
                    )}
                    {post.hasAltText === 1 && (
                      <Badge variant="secondary" className="text-[9px] px-1 py-0">
                        ALT
                      </Badge>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    {post.finalScore != null && (
                      <span className="font-mono text-[10px] text-primary">
                        score {post.finalScore.toFixed(1)}
                      </span>
                    )}
                    {bskyUrl && (
                      <a
                        href={bskyUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-primary hover:underline"
                        aria-label="Open on Bluesky"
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
  );
}
