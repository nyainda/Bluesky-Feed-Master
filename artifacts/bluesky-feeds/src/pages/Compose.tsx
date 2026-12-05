import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  useComposePost,
  useCreateScheduledPost,
  useDeleteScheduledPost,
  useGetBestTimeToPost,
  useGetBlueskyProfile,
  useGetHashtagAnalysis,
  useGetMyPosts,
  useListScheduledPosts,
} from "@workspace/api-client-react";
import { toast } from "sonner";
import {
  CalendarClock,
  Hash,
  Heart,
  ImagePlus,
  Link2,
  Loader2,
  Lock,
  Plus,
  Quote,
  Repeat2,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import PageHeader from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { countGraphemes, timeAgo } from "@/lib/format";
import { cn } from "@/lib/utils";

interface DraftImage {
  dataUrl: string;
  mimeType: string;
  alt: string;
  name: string;
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export default function Compose() {
  const queryClient = useQueryClient();

  const { data: profile } = useGetBlueskyProfile();
  const { data: scheduled = [] } = useListScheduledPosts();
  const { data: bestTime } = useGetBestTimeToPost();
  const { data: hashtagData } = useGetHashtagAnalysis();
  const { data: myPosts } = useGetMyPosts({ limit: 10 });

  const composeMut = useComposePost();
  const scheduleMut = useCreateScheduledPost();
  const deleteSchedMut = useDeleteScheduledPost();

  const [parts, setParts] = useState<string[]>([""]);
  const [images, setImages] = useState<DraftImage[]>([]);
  const [langs, setLangs] = useState<string[]>(["en"]);
  const [quoteUri, setQuoteUri] = useState("");
  const [quoteCid, setQuoteCid] = useState("");
  const [showQuote, setShowQuote] = useState(false);
  const [showLinkCard, setShowLinkCard] = useState(false);
  const [extUri, setExtUri] = useState("");
  const [extTitle, setExtTitle] = useState("");
  const [extDesc, setExtDesc] = useState("");
  const [threadgate, setThreadgate] = useState<"everyone" | "mentioned" | "following" | "nobody">("everyone");
  const [disableQuotes, setDisableQuotes] = useState(false);
  const [mode, setMode] = useState<"now" | "schedule">("now");
  const [scheduledAt, setScheduledAt] = useState("");

  async function handleImagePick(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []).slice(0, 4 - images.length);
    for (const file of files) {
      if (file.size > 950_000) {
        toast.warning(`${file.name} exceeds ~950KB Bluesky blob safety threshold`);
      }
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result ?? "");
        setImages((prev) =>
          prev.length < 4
            ? [
                ...prev,
                {
                  dataUrl: result,
                  mimeType: file.type || "image/jpeg",
                  alt: "",
                  name: file.name,
                },
              ]
            : prev,
        );
      };
      reader.readAsDataURL(file);
    }
    e.target.value = "";
  }

  function updatePart(index: number, val: string) {
    setParts((prev) => prev.map((p, i) => (i === index ? val : p)));
  }

  function addThreadPart() {
    if (parts.length >= 10) {
      toast.info("Up to 10 thread parts supported per compose");
      return;
    }
    setParts((prev) => [...prev, ""]);
  }

  function removePart(index: number) {
    if (parts.length <= 1) return;
    setParts((prev) => prev.filter((_, i) => i !== index));
  }

  function insertHashtag(tag: string) {
    const clean = `#${tag.replace(/^#/, "")}`;
    setParts((prev) => {
      const updated = [...prev];
      const lastIdx = updated.length - 1;
      const cur = updated[lastIdx] || "";
      updated[lastIdx] = cur.trim() ? `${cur.trimEnd()} ${clean}` : clean;
      return updated;
    });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const cleaned = parts.map((p) => p.trim()).filter(Boolean);
    if (cleaned.length === 0) {
      toast.error("Write at least one post before sending");
      return;
    }
    const overLimit = cleaned.find((p) => countGraphemes(p) > 300);
    if (overLimit) {
      toast.error("One or more posts exceed Bluesky's 300-grapheme limit");
      return;
    }

    const [lead, ...rest] = cleaned;

    if (mode === "schedule") {
      if (!scheduledAt) {
        toast.error("Pick a scheduled date/time");
        return;
      }
      try {
        await scheduleMut.mutateAsync({
          data: {
            text: lead,
            threadParts: rest.length > 0 ? rest : undefined,
            scheduledAt: new Date(scheduledAt).toISOString(),
          },
        });
        toast.success("Post scheduled!");
        setParts([""]);
        setImages([]);
        queryClient.invalidateQueries({ queryKey: ["/api/bluesky/scheduled"] });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to schedule post");
      }
      return;
    }

    try {
      const res = await composeMut.mutateAsync({
        data: {
          text: lead,
          threadParts: rest.length > 0 ? rest : undefined,
          langs: langs.length > 0 ? langs : undefined,
          quote: quoteUri.trim() && quoteCid.trim() ? { uri: quoteUri.trim(), cid: quoteCid.trim() } : undefined,
          externalCard:
            showLinkCard && extUri.trim()
              ? {
                  uri: extUri.trim(),
                  title: extTitle.trim() || extUri.trim(),
                  description: extDesc.trim() || undefined,
                }
              : undefined,
          threadgate: threadgate !== "everyone" ? threadgate : undefined,
          disableQuotes: disableQuotes || undefined,
          images:
            images.length > 0
              ? images.map((img) => ({
                  dataBase64: img.dataUrl,
                  mimeType: img.mimeType,
                  alt: img.alt.trim(),
                }))
              : undefined,
        },
      });
      toast.success(`Published ${res.uris?.length ?? 1} post(s) to Bluesky!`);
      setParts([""]);
      setImages([]);
      setQuoteUri("");
      setQuoteCid("");
      setShowQuote(false);
      setExtUri("");
      setExtTitle("");
      setExtDesc("");
      setShowLinkCard(false);
      setThreadgate("everyone");
      setDisableQuotes(false);
      queryClient.invalidateQueries({ queryKey: ["/api/bluesky/my-posts"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to publish post");
    }
  }

  const hashtags =
    (hashtagData as { hashtags?: Array<{ tag: string; avgEngagement: number }> } | undefined)?.hashtags ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Publishing Studio"
        title="Compose & Schedule"
        description="Craft single posts or multi-part threads with image alt-text accessibility, quote embeds, language tags, and automated syndication."
      />

      <div className="grid gap-6 lg:grid-cols-12 items-start">
        {/* Composer Canvas */}
        <form onSubmit={handleSubmit} className="lg:col-span-7 space-y-4">
          <Card>
            <CardHeader className="pb-3 flex flex-row items-center justify-between">
              <div>
                <CardTitle className="text-base">
                  {parts.length > 1 ? `Thread (${parts.length} posts)` : "New Post"}
                </CardTitle>
                <CardDescription>Auto-detects @mentions, links, and #hashtags</CardDescription>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={addThreadPart} className="gap-1">
                <Plus className="h-3.5 w-3.5" /> Add Thread Part
              </Button>
            </CardHeader>
            <CardContent className="space-y-3">
              {parts.map((part, idx) => {
                const count = countGraphemes(part);
                return (
                  <div key={idx} className="rounded-xl border border-border/80 bg-muted/20 p-3 space-y-2">
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span className="font-mono font-medium">
                        {parts.length > 1 ? `Post ${idx + 1}/${parts.length}` : "Draft"}
                      </span>
                      <div className="flex items-center gap-2">
                        <span
                          className={cn(
                            "font-mono tabular-nums",
                            count > 300 ? "text-destructive font-bold" : count > 260 ? "text-amber-500" : "",
                          )}
                        >
                          {count}/300
                        </span>
                        {parts.length > 1 && (
                          <button
                            type="button"
                            onClick={() => removePart(idx)}
                            className="hover:text-destructive"
                            aria-label="Remove thread part"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                    <textarea
                      rows={idx === 0 ? 5 : 3}
                      value={part}
                      onChange={(e) => updatePart(idx, e.target.value)}
                      placeholder={
                        idx === 0
                          ? "Share something great on Bluesky... (#hashtags auto-link)"
                          : "Continue thread..."
                      }
                      className="w-full resize-y bg-transparent text-sm leading-relaxed focus:outline-none"
                    />
                  </div>
                );
              })}

              {/* Image Attachments with Alt Text */}
              {images.length > 0 && (
                <div className="grid gap-3 sm:grid-cols-2 pt-1">
                  {images.map((img, i) => (
                    <div key={i} className="rounded-xl border bg-card p-2 space-y-2 relative">
                      <button
                        type="button"
                        onClick={() => setImages((prev) => prev.filter((_, idx) => idx !== i))}
                        className="absolute right-3 top-3 rounded-full bg-black/70 p-1 text-white hover:bg-black"
                      >
                        <X className="h-3 w-3" />
                      </button>
                      <img
                        src={img.dataUrl}
                        alt={img.alt || img.name}
                        className="h-32 w-full rounded-lg object-cover"
                      />
                      <Input
                        value={img.alt}
                        onChange={(e) =>
                          setImages((prev) =>
                            prev.map((item, idx) => (idx === i ? { ...item, alt: e.target.value } : item)),
                          )
                        }
                        placeholder="Describe image for alt-text..."
                        className="h-8 text-xs"
                      />
                    </div>
                  ))}
                </div>
              )}

              {/* Quote URI optional panel */}
              {showQuote && (
                <div className="rounded-xl border border-border/80 bg-muted/30 p-3 grid gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label className="text-[11px]">Quoted Post AT URI</Label>
                    <Input
                      value={quoteUri}
                      onChange={(e) => setQuoteUri(e.target.value)}
                      placeholder="at://did:plc:.../app.bsky.feed.post/..."
                      className="h-8 font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-[11px]">Quoted Post CID</Label>
                    <Input
                      value={quoteCid}
                      onChange={(e) => setQuoteCid(e.target.value)}
                      placeholder="bafyrei..."
                      className="h-8 font-mono text-xs"
                    />
                  </div>
                </div>
              )}

              {/* External Link Card Embed optional panel */}
              {showLinkCard && (
                <div className="rounded-xl border border-border/80 bg-muted/30 p-3 space-y-2">
                  <div className="text-[11px] font-semibold flex items-center gap-1.5">
                    <Link2 className="h-3.5 w-3.5 text-primary" /> External Link Preview Card (`app.bsky.embed.external`)
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Input
                      value={extUri}
                      onChange={(e) => setExtUri(e.target.value)}
                      placeholder="https://example.com/article"
                      className="h-8 font-mono text-xs"
                    />
                    <Input
                      value={extTitle}
                      onChange={(e) => setExtTitle(e.target.value)}
                      placeholder="Card Headline"
                      className="h-8 text-xs"
                    />
                  </div>
                  <Input
                    value={extDesc}
                    onChange={(e) => setExtDesc(e.target.value)}
                    placeholder="Short card summary (optional)"
                    className="h-8 text-xs"
                  />
                </div>
              )}

              {/* Threadgate & Postgate Controls */}
              {mode === "now" && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/20 px-3 py-2 text-xs">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="h-3.5 w-3.5 text-primary" />
                    <span className="font-medium">Who can reply (Threadgate):</span>
                    <select
                      value={threadgate}
                      onChange={(e) => setThreadgate(e.target.value as typeof threadgate)}
                      className="h-7 rounded-md border border-input bg-background px-2 text-xs"
                    >
                      <option value="everyone">Everyone</option>
                      <option value="mentioned">Mentioned users only</option>
                      <option value="following">People you follow</option>
                      <option value="nobody">Nobody (lock replies)</option>
                    </select>
                  </div>
                  <label className="flex items-center gap-1.5 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={disableQuotes}
                      onChange={(e) => setDisableQuotes(e.target.checked)}
                    />
                    <Lock className="h-3 w-3 text-muted-foreground" />
                    <span>Disable quote-posts (Postgate)</span>
                  </label>
                </div>
              )}

              {/* Toolbar & Scheduling Controls */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs hover:bg-muted/60">
                    <ImagePlus className="h-3.5 w-3.5 text-primary" />
                    <span>Images ({images.length}/4)</span>
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      multiple
                      disabled={mode === "schedule" || images.length >= 4}
                      onChange={handleImagePick}
                      className="hidden"
                    />
                  </label>

                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setShowQuote((v) => !v)}
                    className="h-8 gap-1 text-xs"
                  >
                    <Quote className="h-3.5 w-3.5" /> Quote Post
                  </Button>

                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setShowLinkCard((v) => !v)}
                    className="h-8 gap-1 text-xs"
                  >
                    <Link2 className="h-3.5 w-3.5" /> Link Card
                  </Button>

                  <select
                    value={langs[0] ?? ""}
                    onChange={(e) => setLangs(e.target.value ? [e.target.value] : [])}
                    className="h-8 rounded-md border border-input bg-background px-2 font-mono text-xs"
                    aria-label="Post language"
                  >
                    <option value="en">lang: en</option>
                    <option value="es">lang: es</option>
                    <option value="ja">lang: ja</option>
                    <option value="fr">lang: fr</option>
                    <option value="de">lang: de</option>
                    <option value="pt">lang: pt</option>
                    <option value="">auto</option>
                  </select>
                </div>

                <div className="flex items-center gap-2">
                  <div className="flex rounded-lg border bg-muted/40 p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setMode("now")}
                      className={cn(
                        "rounded-md px-2.5 py-1",
                        mode === "now" ? "bg-card shadow-xs font-medium" : "text-muted-foreground",
                      )}
                    >
                      Post Now
                    </button>
                    <button
                      type="button"
                      onClick={() => setMode("schedule")}
                      className={cn(
                        "rounded-md px-2.5 py-1",
                        mode === "schedule" ? "bg-card shadow-xs font-medium" : "text-muted-foreground",
                      )}
                    >
                      Schedule
                    </button>
                  </div>
                </div>
              </div>

              {mode === "schedule" && (
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between rounded-lg border bg-primary/5 p-3">
                  <Label htmlFor="sched-dt" className="text-xs font-medium">
                    Publish Date &amp; Time (Local)
                  </Label>
                  <Input
                    id="sched-dt"
                    type="datetime-local"
                    value={scheduledAt}
                    onChange={(e) => setScheduledAt(e.target.value)}
                    className="h-8 w-auto font-mono text-xs"
                    required
                  />
                </div>
              )}

              <Button
                type="submit"
                disabled={composeMut.isPending || scheduleMut.isPending}
                className="w-full gap-2"
              >
                {composeMut.isPending || scheduleMut.isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : mode === "schedule" ? (
                  <CalendarClock className="h-4 w-4" />
                ) : (
                  <Send className="h-4 w-4" />
                )}
                {mode === "schedule"
                  ? "Add to Publishing Queue"
                  : parts.length > 1
                    ? `Publish ${parts.length}-Part Thread`
                    : "Publish to Bluesky"}
              </Button>
            </CardContent>
          </Card>

          {/* Suggested Hashtags */}
          {hashtags.length > 0 && (
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center gap-1.5 text-sm">
                  <Sparkles className="h-4 w-4 text-primary" />
                  High-Engagement Hashtags
                </CardTitle>
              </CardHeader>
              <CardContent className="flex flex-wrap gap-1.5">
                {hashtags.slice(0, 12).map((h) => (
                  <Button
                    key={h.tag}
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 gap-1 text-xs"
                    onClick={() => insertHashtag(h.tag)}
                  >
                    <Hash className="h-3 w-3 text-primary" />
                    {h.tag}
                  </Button>
                ))}
              </CardContent>
            </Card>
          )}
        </form>

        {/* Right Preview & Queue Panel */}
        <div className="lg:col-span-5 space-y-4">
          <Card>
            <CardHeader className="pb-3 border-b border-border/60">
              <CardTitle className="text-sm">Live Bluesky Card Preview</CardTitle>
            </CardHeader>
            <CardContent className="p-4 space-y-3">
              {parts.map((text, idx) => (
                <div key={idx} className="flex gap-3">
                  <div className="flex flex-col items-center">
                    {profile?.avatar ? (
                      <img src={profile.avatar} alt="" className="h-9 w-9 rounded-full object-cover" />
                    ) : (
                      <div className="h-9 w-9 rounded-full bg-primary/15 flex items-center justify-center text-xs font-bold text-primary">
                        {(profile?.handle ?? "BS").slice(0, 2).toUpperCase()}
                      </div>
                    )}
                    {idx < parts.length - 1 && <div className="w-0.5 flex-1 bg-border mt-1" />}
                  </div>
                  <div className="min-w-0 flex-1 space-y-1.5 pb-2">
                    <div className="flex items-center gap-1.5 text-xs">
                      <span className="font-semibold truncate">
                        {profile?.displayName || profile?.handle || "Publisher"}
                      </span>
                      <span className="font-mono text-muted-foreground truncate">
                        @{profile?.handle || "bsky.social"}
                      </span>
                    </div>
                    <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">
                      {text || (
                        <span className="text-muted-foreground italic">
                          Start typing to preview your post...
                        </span>
                      )}
                    </p>
                    {idx === 0 && images.length > 0 && (
                      <div className="grid grid-cols-2 gap-1.5 pt-1">
                        {images.map((img, i) => (
                          <div key={i} className="relative overflow-hidden rounded-lg border">
                            <img src={img.dataUrl} alt={img.alt} className="h-24 w-full object-cover" />
                            {img.alt && (
                              <span className="absolute bottom-1 left-1 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[9px] text-white">
                                ALT
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>

          <Tabs defaultValue="queue">
            <TabsList className="grid w-full grid-cols-3">
              <TabsTrigger value="queue">Queue ({scheduled.length})</TabsTrigger>
              <TabsTrigger value="timing">Best Times</TabsTrigger>
              <TabsTrigger value="recent">Recent</TabsTrigger>
            </TabsList>

            <TabsContent value="queue" className="mt-3 space-y-2">
              {scheduled.length === 0 ? (
                <Card className="p-6 text-center text-xs text-muted-foreground">
                  No scheduled posts in queue.
                </Card>
              ) : (
                scheduled.map((item) => (
                  <Card key={item.id} className="p-3 space-y-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <Badge variant={item.status === "sent" ? "default" : "secondary"}>
                        {item.status}
                      </Badge>
                      <span className="font-mono text-muted-foreground">
                        {new Date(item.scheduledAt).toLocaleString()}
                      </span>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 text-destructive"
                        onClick={() =>
                          deleteSchedMut.mutate(
                            { id: item.id },
                            {
                              onSuccess: () => {
                                queryClient.invalidateQueries({ queryKey: ["/api/bluesky/scheduled"] });
                                toast.success("Removed scheduled post");
                              },
                            },
                          )
                        }
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                    <p className="line-clamp-3 text-foreground">{item.text}</p>
                  </Card>
                ))
              )}
            </TabsContent>

            <TabsContent value="timing" className="mt-3 space-y-2">
              {(bestTime?.hourly ?? [])
                .slice()
                .sort((a, b) => b.avgEngagement - a.avgEngagement)
                .slice(0, 6)
                .map((slot) => (
                  <Card key={`${slot.dayOfWeek}-${slot.hour}`} className="p-3 flex items-center justify-between text-xs">
                    <span className="font-medium">
                      {DAY_NAMES[slot.dayOfWeek]} {String(slot.hour).padStart(2, "0")}:00 UTC
                    </span>
                    <Badge variant="outline" className="font-mono">
                      {slot.avgEngagement.toFixed(1)} avg eng
                    </Badge>
                  </Card>
                ))}
            </TabsContent>

            <TabsContent value="recent" className="mt-3 space-y-2">
              {(myPosts?.posts ?? []).map((p) => (
                <Card key={p.uri} className="p-3 space-y-1.5 text-xs">
                  <p className="line-clamp-2 text-foreground">{p.text}</p>
                  <div className="flex items-center justify-between text-muted-foreground font-mono">
                    <span className="flex items-center gap-3">
                      <span className="flex items-center gap-1 text-rose-500">
                        <Heart className="h-3 w-3" /> {p.likes}
                      </span>
                      <span className="flex items-center gap-1 text-emerald-500">
                        <Repeat2 className="h-3 w-3" /> {p.reposts}
                      </span>
                    </span>
                    <span>{timeAgo(p.createdAt)}</span>
                  </div>
                </Card>
              ))}
            </TabsContent>
          </Tabs>
        </div>
      </div>
    </div>
  );
}
