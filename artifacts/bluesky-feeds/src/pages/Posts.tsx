import { useEffect, useState } from "react";
import { useListFeeds } from "@workspace/api-client-react";
import { toast } from "sonner";
import {
  ExternalLink,
  Heart,
  Image as ImageIcon,
  Link2,
  Loader2,
  Repeat2,
  Search,
  Video,
} from "lucide-react";
import PageHeader from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { apiJson } from "@/lib/auth";
import { atUriToBskyPostUrl, formatCompact, splitAlgoTags, timeAgo } from "@/lib/format";
import { cn } from "@/lib/utils";

interface PostRow {
  id: number;
  uri: string;
  cid: string;
  author: string;
  text: string;
  algoTags: string;
  indexedAt: string;
  likes: number;
  reposts: number;
  replies: number;
  quotes: number;
  langs?: string;
  hasMedia?: number;
  hasAltText?: number;
}

export default function Posts() {
  const { data: feeds = [] } = useListFeeds();

  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [feedId, setFeedId] = useState("");
  const [mediaOnly, setMediaOnly] = useState("");
  const [posts, setPosts] = useState<PostRow[]>([]);
  const [total, setTotal] = useState(0);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(t);
  }, [search]);

  async function fetchPosts(nextCursor?: string) {
    if (nextCursor) setLoadingMore(true);
    else setLoading(true);
    try {
      const params = new URLSearchParams({ limit: "30" });
      if (debouncedSearch.trim()) params.set("search", debouncedSearch.trim());
      if (feedId) params.set("feedId", feedId);
      if (mediaOnly) params.set("mediaOnly", mediaOnly);
      if (nextCursor) params.set("cursor", nextCursor);

      const res = await apiJson<{ posts: PostRow[]; cursor?: string; total: number }>(
        `/api/posts?${params.toString()}`,
      );
      setPosts((prev) => (nextCursor ? [...prev, ...res.posts] : res.posts));
      setCursor(res.cursor);
      setTotal(res.total);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load posts");
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }

  useEffect(() => {
    fetchPosts(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearch, feedId, mediaOnly]);

  async function quickReact(action: "like" | "repost", uri: string, cid: string) {
    try {
      await apiJson(`/api/bluesky/${action}`, {
        method: "POST",
        body: JSON.stringify({ uri, cid }),
      });
      toast.success(action === "like" ? "Liked post" : "Reposted");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Action failed");
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Post Stream Explorer"
        title="Indexed Bluesky Posts"
        description="Filter across your entire Jetstream & Search corpus using indexed tag joins — zero full-table scans."
        badge={
          <Badge variant="outline" className="font-mono">
            {formatCompact(total)} matching
          </Badge>
        }
      />

      {/* Filter Toolbar */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-4 lg:flex-row lg:items-center">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search post text..."
              className="pl-9"
            />
          </div>

          <select
            value={feedId}
            onChange={(e) => setFeedId(e.target.value)}
            className="h-10 rounded-md border border-input bg-background px-3 text-sm"
          >
            <option value="">All Feeds</option>
            {feeds.map((f) => (
              <option key={f.id} value={String(f.id)}>
                {f.displayName} (/{f.recordName})
              </option>
            ))}
          </select>

          <div className="flex flex-wrap gap-1.5">
            {[
              { id: "", label: "All Media" },
              { id: "images", label: "Images" },
              { id: "video", label: "Video" },
              { id: "links", label: "Links" },
              { id: "alt_text", label: "Alt-Text" },
            ].map((m) => (
              <button
                key={m.id || "all"}
                type="button"
                onClick={() => setMediaOnly(m.id)}
                className={cn(
                  "rounded-full border px-3 py-1.5 text-xs transition-colors",
                  mediaOnly === m.id
                    ? "border-primary bg-primary text-primary-foreground font-medium"
                    : "border-border bg-muted/30 text-muted-foreground hover:text-foreground",
                )}
              >
                {m.label}
              </button>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Post Grid */}
      {loading ? (
        <div className="grid gap-3 md:grid-cols-2">
          {[1, 2, 3, 4, 5, 6].map((i) => (
            <Card key={i} className="h-36 animate-pulse bg-muted/40" />
          ))}
        </div>
      ) : posts.length === 0 ? (
        <Card className="p-12 text-center text-sm text-muted-foreground">
          No indexed posts match the selected filters.
        </Card>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {posts.map((post) => {
            const url = atUriToBskyPostUrl(post.uri, post.author);
            return (
              <Card key={post.uri} className="flex flex-col justify-between p-4 space-y-3">
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <a
                      href={`https://bsky.app/profile/${post.author}`}
                      target="_blank"
                      rel="noreferrer"
                      className="font-mono text-primary hover:underline truncate max-w-[220px]"
                    >
                      {post.author}
                    </a>
                    <span className="font-mono shrink-0">{timeAgo(post.indexedAt)}</span>
                  </div>
                  <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">
                    {post.text}
                  </p>
                </div>

                <div className="space-y-2 pt-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {splitAlgoTags(post.algoTags).map((tag) => (
                      <Badge key={tag} variant="secondary" className="text-[10px]">
                        {tag}
                      </Badge>
                    ))}
                    {Boolean(post.hasMedia && (post.hasMedia & 1) !== 0) && (
                      <Badge variant="outline" className="gap-1 text-[10px]">
                        <ImageIcon className="h-3 w-3 text-sky-500" /> Image
                      </Badge>
                    )}
                    {Boolean(post.hasMedia && (post.hasMedia & 2) !== 0) && (
                      <Badge variant="outline" className="gap-1 text-[10px]">
                        <Video className="h-3 w-3 text-violet-500" /> Video
                      </Badge>
                    )}
                    {Boolean(post.hasMedia && (post.hasMedia & 4) !== 0) && (
                      <Badge variant="outline" className="gap-1 text-[10px]">
                        <Link2 className="h-3 w-3 text-emerald-500" /> Link
                      </Badge>
                    )}
                    {post.hasAltText === 1 && (
                      <Badge variant="outline" className="text-[10px] border-emerald-500/30 text-emerald-600 dark:text-emerald-400">
                        ALT
                      </Badge>
                    )}
                  </div>

                  <div className="flex items-center justify-between border-t border-border/50 pt-2 text-xs text-muted-foreground">
                    <div className="flex items-center gap-3 font-mono tabular-nums">
                      <button
                        type="button"
                        onClick={() => quickReact("like", post.uri, post.cid)}
                        className="flex items-center gap-1 hover:text-rose-500 transition-colors"
                      >
                        <Heart className="h-3.5 w-3.5" /> {post.likes}
                      </button>
                      <button
                        type="button"
                        onClick={() => quickReact("repost", post.uri, post.cid)}
                        className="flex items-center gap-1 hover:text-emerald-500 transition-colors"
                      >
                        <Repeat2 className="h-3.5 w-3.5" /> {post.reposts}
                      </button>
                    </div>
                    {url && (
                      <a
                        href={url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-primary hover:underline"
                      >
                        Open <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {cursor && (
        <div className="flex justify-center pt-2">
          <Button
            variant="outline"
            onClick={() => fetchPosts(cursor)}
            disabled={loadingMore}
            className="gap-2"
          >
            {loadingMore && <Loader2 className="h-4 w-4 animate-spin" />}
            Load More Posts
          </Button>
        </div>
      )}
    </div>
  );
}
