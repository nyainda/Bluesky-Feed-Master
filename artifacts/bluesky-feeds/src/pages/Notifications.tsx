import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AtSign,
  CheckCheck,
  Heart,
  Loader2,
  MessageSquare,
  Quote,
  RefreshCw,
  Repeat2,
  Reply,
  Send,
  UserPlus,
} from "lucide-react";
import PageHeader from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { apiJson } from "@/lib/auth";
import { atUriToBskyPostUrl, timeAgo } from "@/lib/format";
import { cn } from "@/lib/utils";

interface BskyNotification {
  uri: string;
  cid: string;
  reason: string;
  reasonSubject?: string | null;
  isRead: boolean;
  indexedAt: string;
  author: {
    did: string;
    handle: string;
    displayName: string | null;
    avatar: string | null;
  };
  record?: { text?: string } | null;
}

const REASON_META: Record<string, { label: string; icon: typeof Heart; color: string }> = {
  like: { label: "Liked", icon: Heart, color: "text-rose-500" },
  repost: { label: "Reposted", icon: Repeat2, color: "text-emerald-500" },
  follow: { label: "Followed", icon: UserPlus, color: "text-sky-500" },
  reply: { label: "Replied", icon: MessageSquare, color: "text-indigo-500" },
  mention: { label: "Mentioned", icon: AtSign, color: "text-amber-500" },
  quote: { label: "Quoted", icon: Quote, color: "text-violet-500" },
};

export default function Notifications() {
  const queryClient = useQueryClient();
  const [reasonFilter, setReasonFilter] = useState<string>("all");
  const [markingSeen, setMarkingSeen] = useState(false);
  const [replyTarget, setReplyTarget] = useState<BskyNotification | null>(null);
  const [replyText, setReplyText] = useState("");
  const [sendingReply, setSendingReply] = useState(false);

  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: [`/api/bluesky/notifications`, reasonFilter],
    queryFn: () => {
      const qs = new URLSearchParams({ limit: "60" });
      if (reasonFilter !== "all") qs.set("reasons", reasonFilter);
      return apiJson<{ notifications: BskyNotification[] }>(
        `/api/bluesky/notifications?${qs.toString()}`,
      );
    },
  });

  async function handleMarkSeen() {
    setMarkingSeen(true);
    try {
      await apiJson("/api/bluesky/notifications/seen", { method: "POST" });
      toast.success("All notifications marked as seen");
      queryClient.invalidateQueries({ queryKey: ["/api/stats/pulse"] });
      refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to mark seen");
    } finally {
      setMarkingSeen(false);
    }
  }

  async function handleSendReply(e: React.FormEvent) {
    e.preventDefault();
    if (!replyTarget || !replyText.trim()) return;
    setSendingReply(true);
    try {
      await apiJson("/api/bluesky/compose", {
        method: "POST",
        body: JSON.stringify({
          text: replyText.trim(),
          replyTo: { uri: replyTarget.uri, cid: replyTarget.cid },
        }),
      });
      toast.success(`Replied to @${replyTarget.author.handle}`);
      setReplyTarget(null);
      setReplyText("");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send reply");
    } finally {
      setSendingReply(false);
    }
  }

  const notifications = data?.notifications ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Publisher Inbox"
        title="Notifications"
        description="Monitor replies, mentions, quote-posts, likes, and new followers on your Bluesky publisher account."
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isFetching} className="gap-1.5">
              <RefreshCw className={cn("h-3.5 w-3.5", isFetching && "animate-spin")} />
              Refresh
            </Button>
            <Button size="sm" onClick={handleMarkSeen} disabled={markingSeen} className="gap-1.5">
              {markingSeen ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCheck className="h-3.5 w-3.5" />}
              Mark All Read
            </Button>
          </>
        }
      />

      <div className="flex flex-wrap gap-1.5">
        {["all", "reply", "mention", "quote", "follow", "like", "repost"].map((reason) => (
          <button
            key={reason}
            type="button"
            onClick={() => setReasonFilter(reason)}
            className={cn(
              "rounded-full border px-3 py-1.5 text-xs capitalize transition-colors",
              reasonFilter === reason
                ? "border-primary bg-primary text-primary-foreground font-medium"
                : "border-border bg-card text-muted-foreground hover:text-foreground",
            )}
          >
            {reason}
          </button>
        ))}
      </div>

      {isLoading ? (
        <div className="space-y-2.5">
          {[1, 2, 3, 4].map((i) => (
            <Card key={i} className="h-20 animate-pulse bg-muted/40" />
          ))}
        </div>
      ) : notifications.length === 0 ? (
        <Card className="p-12 text-center text-sm text-muted-foreground">
          No notifications in this filter view.
        </Card>
      ) : (
        <div className="space-y-2">
          {notifications.map((n) => {
            const meta = REASON_META[n.reason] ?? {
              label: n.reason,
              icon: MessageSquare,
              color: "text-muted-foreground",
            };
            const Icon = meta.icon;
            const url = atUriToBskyPostUrl(n.uri, n.author.did);
            const canReply = ["reply", "mention", "quote"].includes(n.reason);

            return (
              <Card
                key={`${n.uri}-${n.indexedAt}`}
                className={cn(
                  "flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between transition-colors",
                  !n.isRead && "border-primary/40 bg-primary/5",
                )}
              >
                <div className="flex items-start gap-3 min-w-0">
                  <div className={cn("mt-1 rounded-full bg-muted p-2 shrink-0", meta.color)}>
                    <Icon className="h-4 w-4" />
                  </div>
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      {n.author.avatar && (
                        <img src={n.author.avatar} alt="" className="h-5 w-5 rounded-full object-cover" />
                      )}
                      <span className="font-semibold text-foreground">
                        {n.author.displayName || n.author.handle}
                      </span>
                      <span className="font-mono text-muted-foreground">@{n.author.handle}</span>
                      <Badge variant="outline" className="text-[10px]">
                        {meta.label}
                      </Badge>
                      {!n.isRead && (
                        <Badge className="text-[10px] px-1.5 py-0">New</Badge>
                      )}
                    </div>
                    {n.record?.text && (
                      <p className="text-sm text-foreground/90 leading-relaxed break-words">
                        {n.record.text}
                      </p>
                    )}
                    <div className="flex items-center gap-3 text-[11px] font-mono text-muted-foreground">
                      <span>{timeAgo(n.indexedAt)}</span>
                      {url && (
                        <a href={url} target="_blank" rel="noreferrer" className="text-primary hover:underline">
                          View on Bluesky
                        </a>
                      )}
                    </div>
                  </div>
                </div>

                {canReply && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setReplyTarget(n);
                      setReplyText("");
                    }}
                    className="gap-1.5 shrink-0 self-start"
                  >
                    <Reply className="h-3.5 w-3.5" /> Reply
                  </Button>
                )}
              </Card>
            );
          })}
        </div>
      )}

      <Dialog open={Boolean(replyTarget)} onOpenChange={(o) => !o && setReplyTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reply to @{replyTarget?.author.handle}</DialogTitle>
            <DialogDescription className="line-clamp-2">
              {replyTarget?.record?.text}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSendReply} className="space-y-4">
            <Textarea
              rows={4}
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              placeholder="Write your reply..."
              required
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setReplyTarget(null)}>
                Cancel
              </Button>
              <Button type="submit" disabled={sendingReply} className="gap-1.5">
                {sendingReply ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                Send Reply
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
