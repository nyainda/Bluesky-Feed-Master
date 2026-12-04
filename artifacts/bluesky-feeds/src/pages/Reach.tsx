import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  CheckCircle2,
  Loader2,
  Plus,
  Send,
  Share2,
  Trash2,
  XCircle,
  Zap,
} from "lucide-react";
import PageHeader from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { apiJson } from "@/lib/auth";
import { timeAgo } from "@/lib/format";

interface SyndicationPlatformRow {
  id: number;
  platform: "mastodon" | "twitter" | "threads";
  label: string;
  config: Record<string, string>;
  enabled: boolean;
  createdAt: string;
}

interface SyndicationLogRow {
  id: number;
  post_uri: string;
  platform: string;
  status: string;
  external_id: string | null;
  error: string | null;
  created_at: string;
}

interface AmplifyRow {
  id: number;
  post_uri: string;
  post_text: string;
  amplify_at: string;
  status: string;
  error: string | null;
}

export default function Reach() {
  const queryClient = useQueryClient();

  const { data: platformsData } = useQuery({
    queryKey: ["/api/syndication/platforms"],
    queryFn: () => apiJson<{ platforms: SyndicationPlatformRow[] }>("/api/syndication/platforms"),
  });

  const { data: logsData } = useQuery({
    queryKey: ["/api/syndication/log"],
    queryFn: () => apiJson<{ log: SyndicationLogRow[] }>("/api/syndication/log?limit=30"),
  });

  const { data: ampData } = useQuery({
    queryKey: ["/api/syndication/amplify"],
    queryFn: () => apiJson<{ queue: AmplifyRow[] }>("/api/syndication/amplify"),
  });

  const [addOpen, setAddOpen] = useState(false);
  const [platformType, setPlatformType] = useState<"mastodon" | "twitter" | "threads">("mastodon");
  const [label, setLabel] = useState("");
  const [instanceUrl, setInstanceUrl] = useState("https://mastodon.social");
  const [accessToken, setAccessToken] = useState("");
  const [userId, setUserId] = useState("");
  const [savingPlatform, setSavingPlatform] = useState(false);

  const [triggerUri, setTriggerUri] = useState("");
  const [triggerText, setTriggerText] = useState("");
  const [triggering, setTriggering] = useState(false);

  const [ampUri, setAmpUri] = useState("");
  const [ampCid, setAmpCid] = useState("");
  const [ampText, setAmpText] = useState("");
  const [ampAt, setAmpAt] = useState("");

  async function handleAddPlatform(e: React.FormEvent) {
    e.preventDefault();
    setSavingPlatform(true);
    try {
      const config =
        platformType === "mastodon"
          ? { instanceUrl: instanceUrl.trim(), accessToken: accessToken.trim() }
          : platformType === "threads"
            ? { userId: userId.trim(), accessToken: accessToken.trim() }
            : { apiKey: accessToken.trim() };

      await apiJson("/api/syndication/platforms", {
        method: "POST",
        body: JSON.stringify({
          platform: platformType,
          label: label.trim() || `${platformType} account`,
          config,
        }),
      });
      toast.success("Syndication target added");
      setAddOpen(false);
      setLabel("");
      setAccessToken("");
      queryClient.invalidateQueries({ queryKey: ["/api/syndication/platforms"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to add platform");
    } finally {
      setSavingPlatform(false);
    }
  }

  async function togglePlatform(id: number, enabled: boolean) {
    try {
      await apiJson(`/api/syndication/platforms/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !enabled }),
      });
      queryClient.invalidateQueries({ queryKey: ["/api/syndication/platforms"] });
    } catch {
      toast.error("Failed to toggle target");
    }
  }

  async function deletePlatform(id: number) {
    try {
      await apiJson(`/api/syndication/platforms/${id}`, { method: "DELETE" });
      queryClient.invalidateQueries({ queryKey: ["/api/syndication/platforms"] });
      toast.success("Platform removed");
    } catch {
      toast.error("Failed to remove platform");
    }
  }

  async function handleManualTrigger(e: React.FormEvent) {
    e.preventDefault();
    setTriggering(true);
    try {
      await apiJson("/api/syndication/trigger", {
        method: "POST",
        body: JSON.stringify({ postUri: triggerUri.trim(), text: triggerText.trim() }),
      });
      toast.success("Cross-post triggered cleanly");
      setTriggerUri("");
      setTriggerText("");
      queryClient.invalidateQueries({ queryKey: ["/api/syndication/log"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to syndicate");
    } finally {
      setTriggering(false);
    }
  }

  async function handleScheduleAmplify(e: React.FormEvent) {
    e.preventDefault();
    try {
      await apiJson("/api/syndication/amplify", {
        method: "POST",
        body: JSON.stringify({
          postUri: ampUri.trim(),
          postCid: ampCid.trim(),
          postText: ampText.trim(),
          amplifyAt: new Date(ampAt).toISOString(),
        }),
      });
      toast.success("Repost amplification scheduled");
      setAmpUri("");
      setAmpCid("");
      setAmpText("");
      setAmpAt("");
      queryClient.invalidateQueries({ queryKey: ["/api/syndication/amplify"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to schedule amplification");
    }
  }

  async function deleteAmplify(id: number) {
    try {
      await apiJson(`/api/syndication/amplify/${id}`, { method: "DELETE" });
      queryClient.invalidateQueries({ queryKey: ["/api/syndication/amplify"] });
    } catch {
      toast.error("Failed to delete amplification item");
    }
  }

  const platforms = platformsData?.platforms ?? [];
  const logs = logsData?.log ?? [];
  const queue = ampData?.queue ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Syndication & Boost"
        title="Reach & Cross-Posting"
        description="Mirror Bluesky posts to Mastodon, X/Twitter, or Threads and schedule timed repost amplifications."
        actions={
          <Button onClick={() => setAddOpen(true)} className="gap-1.5">
            <Plus className="h-4 w-4" /> Connect Platform
          </Button>
        }
      />

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Connected Platforms */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Share2 className="h-4 w-4 text-primary" />
              Syndication Targets ({platforms.length})
            </CardTitle>
            <CardDescription>Auto-receives every new post composed in FeedForge</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {platforms.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">
                No cross-posting destinations connected yet.
              </p>
            ) : (
              platforms.map((p) => (
                <div
                  key={p.id}
                  className="flex items-center justify-between rounded-xl border p-3 text-sm"
                >
                  <div>
                    <div className="flex items-center gap-2 font-medium">
                      <span>{p.label}</span>
                      <Badge variant="outline" className="text-[10px] uppercase">
                        {p.platform}
                      </Badge>
                    </div>
                    <div className="font-mono text-[11px] text-muted-foreground">
                      {p.config.instanceUrl || "Token configured"}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Switch
                      checked={p.enabled}
                      onCheckedChange={() => togglePlatform(p.id, p.enabled)}
                    />
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-destructive"
                      onClick={() => deletePlatform(p.id)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              ))
            )}
          </CardContent>
        </Card>

        {/* Manual Trigger Cross-Post */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Send className="h-4 w-4 text-primary" />
              Manual Syndication Trigger
            </CardTitle>
            <CardDescription>Send any Bluesky post text immediately to active targets</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleManualTrigger} className="space-y-3">
              <div className="space-y-1">
                <Label className="text-xs">Post AT URI</Label>
                <Input
                  value={triggerUri}
                  onChange={(e) => setTriggerUri(e.target.value)}
                  placeholder="at://did:plc:.../app.bsky.feed.post/..."
                  className="font-mono text-xs"
                  required
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Post Content</Label>
                <textarea
                  rows={3}
                  value={triggerText}
                  onChange={(e) => setTriggerText(e.target.value)}
                  placeholder="Text to mirror..."
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                  required
                />
              </div>
              <Button type="submit" disabled={triggering} size="sm" className="gap-1.5">
                {triggering && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Syndicate Now
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>

      {/* Delayed Amplification + Delivery Log */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Zap className="h-4 w-4 text-amber-500" />
              Delayed Self-Repost Amplifier
            </CardTitle>
            <CardDescription>Schedule timed reposts to catch secondary timezone waves</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <form onSubmit={handleScheduleAmplify} className="space-y-2.5">
              <div className="grid gap-2 sm:grid-cols-2">
                <Input
                  value={ampUri}
                  onChange={(e) => setAmpUri(e.target.value)}
                  placeholder="Post AT URI"
                  className="font-mono text-xs"
                  required
                />
                <Input
                  value={ampCid}
                  onChange={(e) => setAmpCid(e.target.value)}
                  placeholder="Post CID"
                  className="font-mono text-xs"
                  required
                />
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <Input
                  value={ampText}
                  onChange={(e) => setAmpText(e.target.value)}
                  placeholder="Optional note"
                  className="text-xs"
                />
                <Input
                  type="datetime-local"
                  value={ampAt}
                  onChange={(e) => setAmpAt(e.target.value)}
                  className="font-mono text-xs"
                  required
                />
              </div>
              <Button type="submit" size="sm" variant="secondary">
                Queue Amplification
              </Button>
            </form>

            <div className="space-y-2 max-h-60 overflow-y-auto pt-2">
              {queue.map((q) => (
                <div key={q.id} className="flex items-center justify-between rounded-lg border p-2.5 text-xs">
                  <div className="min-w-0">
                    <div className="font-medium truncate">{q.post_text || q.post_uri}</div>
                    <div className="font-mono text-[11px] text-muted-foreground">
                      {new Date(q.amplify_at).toLocaleString()} • {q.status}
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 text-destructive shrink-0"
                    onClick={() => deleteAmplify(q.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Syndication Delivery Log</CardTitle>
            <CardDescription>Recent cross-posting attempts &amp; external IDs</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2 max-h-96 overflow-y-auto">
            {logs.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">No syndication logs yet.</p>
            ) : (
              logs.map((l) => (
                <div key={l.id} className="flex items-start justify-between gap-2 rounded-lg border p-2.5 text-xs">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5 font-medium">
                      {l.status === "sent" ? (
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
                      ) : (
                        <XCircle className="h-3.5 w-3.5 text-rose-500" />
                      )}
                      <span className="uppercase font-mono">{l.platform}</span>
                      <span className="text-muted-foreground">• {l.status}</span>
                    </div>
                    <div className="font-mono text-[11px] text-muted-foreground truncate">
                      {l.error || l.external_id || l.post_uri}
                    </div>
                  </div>
                  <span className="font-mono text-[11px] text-muted-foreground shrink-0">
                    {timeAgo(l.created_at)}
                  </span>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>

      {/* Add Platform Modal */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Connect Cross-Posting Platform</DialogTitle>
            <DialogDescription>Store credentials securely in Cloudflare D1 for automated syndication.</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleAddPlatform} className="space-y-3">
            <div className="space-y-1">
              <Label>Platform</Label>
              <select
                value={platformType}
                onChange={(e) => setPlatformType(e.target.value as "mastodon" | "twitter" | "threads")}
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="mastodon">Mastodon</option>
                <option value="threads">Threads</option>
                <option value="twitter">X / Twitter</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label>Label</Label>
              <Input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="@myaccount@mastodon.social"
              />
            </div>
            {platformType === "mastodon" && (
              <div className="space-y-1">
                <Label>Instance URL</Label>
                <Input
                  value={instanceUrl}
                  onChange={(e) => setInstanceUrl(e.target.value)}
                  placeholder="https://mastodon.social"
                />
              </div>
            )}
            {platformType === "threads" && (
              <div className="space-y-1">
                <Label>Threads User ID</Label>
                <Input value={userId} onChange={(e) => setUserId(e.target.value)} placeholder="123456789" />
              </div>
            )}
            <div className="space-y-1">
              <Label>Access Token / API Key</Label>
              <Input
                type="password"
                value={accessToken}
                onChange={(e) => setAccessToken(e.target.value)}
                required
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setAddOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={savingPlatform}>
                {savingPlatform ? "Saving..." : "Save Target"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
