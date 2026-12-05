import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  getGetStarterPackOverlapQueryKey,
  useGetStarterPackOverlap,
  useListFeeds,
} from "@workspace/api-client-react";
import { toast } from "sonner";
import {
  Compass,
  Download,
  ExternalLink,
  GitCompare,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Users,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { apiJson } from "@/lib/auth";
import { atUriToBskyPostUrl } from "@/lib/format";

interface StarterPackItem {
  uri: string;
  cid: string;
  name: string;
  description: string | null;
  listUri: string | null;
  listItemCount: number;
  joinedWeekCount: number;
  joinedAllTimeCount: number;
  creator: { did: string; handle: string; displayName: string | null; avatar: string | null };
}

interface PreviewMember {
  did: string;
  handle: string;
  displayName: string | null;
  avatar: string | null;
  description: string | null;
}

export default function StarterPacksTab() {
  const queryClient = useQueryClient();
  const { data: feeds = [] } = useListFeeds();

  const [actorQuery, setActorQuery] = useState("");
  const [inspectUri, setInspectUri] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<{
    uri: string;
    listUri: string;
    name: string;
    description: string | null;
    memberCount: number;
    members: PreviewMember[];
  } | null>(null);
  const [importFeedId, setImportFeedId] = useState<string>("");
  const [importingToFeed, setImportingToFeed] = useState(false);

  // Publish new starter pack state
  const [packName, setPackName] = useState("");
  const [packDesc, setPackDesc] = useState("");
  const [memberHandlesOrDids, setMemberHandlesOrDids] = useState("");
  const [linkedFeedUri, setLinkedFeedUri] = useState("");
  const [creatingPack, setCreatingPack] = useState(false);

  // Overlap Explorer
  const [overlapUriA, setOverlapUriA] = useState("");
  const [overlapUriB, setOverlapUriB] = useState("");
  const [compareTrigger, setCompareTrigger] = useState<{ uriA: string; uriB: string } | null>(null);
  const { data: overlapRes, isFetching: comparingOverlap } = useGetStarterPackOverlap(
    compareTrigger ?? { uriA: "", uriB: "" },
    {
      query: {
        queryKey: getGetStarterPackOverlapQueryKey(compareTrigger ?? { uriA: "", uriB: "" }),
        enabled: Boolean(compareTrigger?.uriA && compareTrigger?.uriB),
      },
    },
  );

  const { data: packsData, refetch: refetchPacks, isFetching } = useQuery({
    queryKey: ["/api/bluesky/starter-packs", actorQuery],
    queryFn: () => {
      const qs = actorQuery.trim() ? `?actor=${encodeURIComponent(actorQuery.trim())}` : "";
      return apiJson<{ starterPacks: StarterPackItem[] }>(`/api/bluesky/starter-packs${qs}`);
    },
  });

  async function handlePreview(uriToLoad?: string) {
    const uri = (uriToLoad ?? inspectUri).trim();
    if (!uri.startsWith("at://")) {
      toast.error("Paste a valid at:// Starter Pack or List URI");
      return;
    }
    setPreviewing(true);
    try {
      const res = await apiJson<typeof preview>(
        `/api/bluesky/starter-pack-preview?uri=${encodeURIComponent(uri)}`,
      );
      setPreview(res);
      setInspectUri(uri);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to inspect URI");
    } finally {
      setPreviewing(false);
    }
  }

  async function handleImportToFeed() {
    if (!preview || !importFeedId) {
      toast.error("Select a feed to import members into");
      return;
    }
    setImportingToFeed(true);
    try {
      const res = await apiJson<{ ok: boolean; addedCount: number; totalAllowedAuthors: number }>(
        `/api/feeds/${importFeedId}/sync-list`,
        {
          method: "POST",
          body: JSON.stringify({ listUri: preview.listUri || preview.uri, mode: "merge" }),
        },
      );
      toast.success(
        `Synced ${res.addedCount} authors to feed allowlist (${res.totalAllowedAuthors} total)`,
      );
      queryClient.invalidateQueries({ queryKey: ["/api/feeds"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to import members");
    } finally {
      setImportingToFeed(false);
    }
  }

  async function handleFollowAllPreview() {
    if (!preview || preview.members.length === 0) return;
    try {
      const res = await apiJson<{ followed: number; skipped: number; failed: number }>(
        "/api/bluesky/bulk-follow",
        {
          method: "POST",
          body: JSON.stringify({ dids: preview.members.slice(0, 50).map((m) => m.did) }),
        },
      );
      toast.success(`Followed ${res.followed} members (${res.skipped} skipped)`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Bulk follow failed");
    }
  }

  async function handleCreatePack(e: React.FormEvent) {
    e.preventDefault();
    const tokens = memberHandlesOrDids
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const dids = tokens.filter((t) => t.startsWith("did:"));
    if (dids.length === 0) {
      toast.error("Provide at least one member DID (did:plc:... or use Preview to copy DIDs)");
      return;
    }

    setCreatingPack(true);
    try {
      const res = await apiJson<{ ok: boolean; uri: string; memberCount: number }>(
        "/api/bluesky/starter-packs",
        {
          method: "POST",
          body: JSON.stringify({
            name: packName.trim(),
            description: packDesc.trim() || undefined,
            memberDids: dids,
            feedUris: linkedFeedUri.trim().startsWith("at://") ? [linkedFeedUri.trim()] : undefined,
          }),
        },
      );
      toast.success(`Starter Pack published with ${res.memberCount} members!`);
      setPackName("");
      setPackDesc("");
      setMemberHandlesOrDids("");
      setLinkedFeedUri("");
      refetchPacks();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to create starter pack");
    } finally {
      setCreatingPack(false);
    }
  }

  const starterPacks = packsData?.starterPacks ?? [];

  return (
    <div className="space-y-6">
      {/* Browse & Preview */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Compass className="h-4 w-4 text-primary" />
              Discover Actor Starter Packs
            </CardTitle>
            <CardDescription>
              Browse Starter Packs published by your publisher account or any Bluesky handle/DID.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                refetchPacks();
              }}
              className="flex gap-2"
            >
              <Input
                value={actorQuery}
                onChange={(e) => setActorQuery(e.target.value)}
                placeholder="Actor handle (leave blank for your own)..."
                className="h-9"
              />
              <Button type="submit" variant="secondary" size="sm" disabled={isFetching} className="gap-1.5">
                {isFetching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
                Fetch
              </Button>
            </form>

            <div className="space-y-2.5 max-h-96 overflow-y-auto">
              {starterPacks.length === 0 ? (
                <p className="py-8 text-center text-xs text-muted-foreground">
                  No Starter Packs found for this actor yet.
                </p>
              ) : (
                starterPacks.map((sp) => {
                  const url = atUriToBskyPostUrl(sp.uri, sp.creator.did);
                  return (
                    <div key={sp.uri} className="rounded-xl border p-3 space-y-2 text-xs">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="font-semibold text-sm">{sp.name}</div>
                          <div className="font-mono text-[11px] text-muted-foreground">
                            by @{sp.creator.handle} • {sp.listItemCount} members • {sp.joinedAllTimeCount} joined
                          </div>
                        </div>
                        {url && (
                          <a href={url} target="_blank" rel="noreferrer" className="text-primary">
                            <ExternalLink className="h-3.5 w-3.5" />
                          </a>
                        )}
                      </div>
                      {sp.description && (
                        <p className="line-clamp-2 text-muted-foreground">{sp.description}</p>
                      )}
                      <div className="flex items-center gap-2 pt-1">
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs"
                          onClick={() => handlePreview(sp.uri)}
                        >
                          Inspect Members
                        </Button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </CardContent>
        </Card>

        {/* Preview & Sync Card */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Users className="h-4 w-4 text-primary" />
              Inspect Starter Pack or List URI
            </CardTitle>
            <CardDescription>
              Paste any `at://.../app.bsky.graph.starterpack/...` or `app.bsky.graph.list/...` URI to inspect and sync members.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex gap-2">
              <Input
                value={inspectUri}
                onChange={(e) => setInspectUri(e.target.value)}
                placeholder="at://did:plc:.../app.bsky.graph.starterpack/..."
                className="h-9 font-mono text-xs"
              />
              <Button size="sm" onClick={() => handlePreview()} disabled={previewing}>
                {previewing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Preview"}
              </Button>
            </div>

            {preview && (
              <div className="space-y-3 rounded-xl border border-primary/25 bg-primary/5 p-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold text-sm">{preview.name}</div>
                    <div className="text-xs text-muted-foreground">{preview.memberCount} members loaded</div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="h-7 text-xs"
                    onClick={handleFollowAllPreview}
                  >
                    Follow Top 50
                  </Button>
                </div>

                {feeds.length > 0 && (
                  <div className="flex flex-col gap-2 sm:flex-row pt-1">
                    <select
                      value={importFeedId}
                      onChange={(e) => setImportFeedId(e.target.value)}
                      className="h-8 flex-1 rounded-md border border-input bg-background px-2 text-xs"
                    >
                      <option value="">Import members into a feed allowlist...</option>
                      {feeds.map((f) => (
                        <option key={f.id} value={String(f.id)}>
                          {f.displayName} (/{f.recordName})
                        </option>
                      ))}
                    </select>
                    <Button
                      size="sm"
                      disabled={importingToFeed || !importFeedId}
                      onClick={handleImportToFeed}
                      className="h-8 gap-1 text-xs"
                    >
                      <Download className="h-3.5 w-3.5" /> Sync to Feed
                    </Button>
                  </div>
                )}

                <div className="max-h-56 overflow-y-auto space-y-1.5 pt-1">
                  {preview.members.slice(0, 40).map((m) => (
                    <div
                      key={m.did}
                      className="flex items-center justify-between rounded-lg bg-background/80 px-2.5 py-1.5 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {m.avatar && <img src={m.avatar} alt="" className="h-5 w-5 rounded-full" />}
                        <span className="truncate font-medium">{m.displayName || m.handle}</span>
                        <span className="font-mono text-muted-foreground truncate">@{m.handle}</span>
                      </div>
                      <Badge variant="outline" className="font-mono text-[9px] shrink-0">
                        {m.did.slice(0, 14)}...
                      </Badge>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Create Starter Pack Studio */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Sparkles className="h-4 w-4 text-primary" />
            Publish New Bluesky Starter Pack
          </CardTitle>
          <CardDescription>
            Creates a Bluesky curated list + Starter Pack record linked optionally to your custom feeds.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleCreatePack} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>Starter Pack Name</Label>
                <Input
                  value={packName}
                  onChange={(e) => setPackName(e.target.value)}
                  placeholder="ATProto & Feed Creators"
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label>Linked Feed AT URI (optional)</Label>
                <Input
                  value={linkedFeedUri}
                  onChange={(e) => setLinkedFeedUri(e.target.value)}
                  placeholder="at://did:plc:.../app.bsky.feed.generator/..."
                  className="font-mono text-xs"
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label>Description</Label>
              <Input
                value={packDesc}
                onChange={(e) => setPackDesc(e.target.value)}
                placeholder="Essential builders, researchers, and custom feed authors on Bluesky"
              />
            </div>
            <div className="space-y-1.5">
              <Label>Member DIDs (up to 50, comma or newline separated)</Label>
              <textarea
                rows={3}
                value={memberHandlesOrDids}
                onChange={(e) => setMemberHandlesOrDids(e.target.value)}
                placeholder="did:plc:..."
                className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs"
                required
              />
            </div>
            <Button type="submit" disabled={creatingPack} className="gap-1.5">
              {creatingPack ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              Publish Starter Pack on Bluesky
            </Button>
          </form>
        </CardContent>
      </Card>

      {/* Starter Pack / List Overlap Explorer */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <GitCompare className="h-4 w-4 text-primary" />
            Starter Pack Overlap &amp; Diff Explorer
          </CardTitle>
          <CardDescription>
            Compare two Bluesky Starter Packs or Lists (`at://...`) to find shared creators vs unique audiences.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              value={overlapUriA}
              onChange={(e) => setOverlapUriA(e.target.value)}
              placeholder="Pack / List A URI (at://did:plc:...)"
              className="font-mono text-xs"
            />
            <Input
              value={overlapUriB}
              onChange={(e) => setOverlapUriB(e.target.value)}
              placeholder="Pack / List B URI (at://did:plc:...)"
              className="font-mono text-xs"
            />
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={comparingOverlap}
            onClick={() => {
              if (!overlapUriA.trim().startsWith("at://") || !overlapUriB.trim().startsWith("at://")) {
                toast.error("Paste valid at:// URIs for both Pack A and Pack B");
                return;
              }
              setCompareTrigger({ uriA: overlapUriA.trim(), uriB: overlapUriB.trim() });
            }}
            className="gap-1.5"
          >
            {comparingOverlap ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <GitCompare className="h-3.5 w-3.5" />}
            Compare Audiences
          </Button>

          {overlapRes && (
            <div className="space-y-3 rounded-xl border bg-muted/20 p-4 text-xs">
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="rounded-lg border bg-background p-2">
                  <div className="font-mono text-base font-bold text-primary">
                    {overlapRes.shared?.length ?? 0}
                  </div>
                  <div className="text-[11px] text-muted-foreground">Shared Members</div>
                </div>
                <div className="rounded-lg border bg-background p-2">
                  <div className="font-mono text-base font-bold">
                    {overlapRes.onlyInA?.length ?? 0}
                  </div>
                  <div className="text-[11px] text-muted-foreground truncate">
                    Unique to {overlapRes.packA?.name ?? "A"}
                  </div>
                </div>
                <div className="rounded-lg border bg-background p-2">
                  <div className="font-mono text-base font-bold">
                    {overlapRes.onlyInB?.length ?? 0}
                  </div>
                  <div className="text-[11px] text-muted-foreground truncate">
                    Unique to {overlapRes.packB?.name ?? "B"}
                  </div>
                </div>
              </div>
              {(overlapRes.shared?.length ?? 0) > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {overlapRes.shared!.slice(0, 20).map((m) => (
                    <Badge key={m.did} variant="outline" className="font-mono text-[10px]">
                      @{m.handle}
                    </Badge>
                  ))}
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
