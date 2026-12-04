import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useGetD1Budget, useGetMcpInfo } from "@workspace/api-client-react";
import { toast } from "sonner";
import {
  Activity,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  Database,
  KeyRound,
  Loader2,
  Play,
  RefreshCw,
  Server,
  ShieldCheck,
  Wrench,
  XCircle,
} from "lucide-react";
import PageHeader from "@/components/PageHeader";
import WebhookNotifications from "@/components/WebhookNotifications";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  apiJson,
  clearStoredApiKey,
  getStoredApiKey,
  resolveApiUrl,
  setStoredApiKey,
} from "@/lib/auth";
import { formatCompact, timeAgo } from "@/lib/format";

interface ConfigStatus {
  FEEDGEN_HOSTNAME: boolean;
  FEEDGEN_PUBLISHER_DID: boolean;
  BLUESKY_HANDLE: boolean;
  BLUESKY_APP_PASSWORD: boolean;
  ADMIN_API_KEY?: boolean;
  hostname?: string | null;
  publisherDid?: string | null;
  handle?: string | null;
}

interface CronHealth {
  ok: boolean;
  active?: boolean;
  isHealthy?: boolean;
  lastCronTick?: string | null;
  lastSlot?: string | null;
  backfillCursor?: string | null;
  jetstream?: {
    lastRun?: string | null;
    lastIndexed?: number;
    lastEvents?: number;
    lagSeconds?: number | null;
    stalled?: boolean;
    cappedAtMaxEvents?: boolean;
  };
}

export default function Settings() {
  const queryClient = useQueryClient();

  const { data: config } = useQuery({
    queryKey: ["/api/config/status"],
    queryFn: () => apiJson<ConfigStatus>("/api/config/status"),
  });

  const { data: cronHealth, refetch: refetchCron } = useQuery({
    queryKey: ["/api/admin/cron-health"],
    queryFn: () => apiJson<CronHealth>("/api/admin/cron-health"),
  });

  const { data: budget } = useGetD1Budget({ days: 14 });
  const { data: mcpInfo } = useGetMcpInfo();

  const [testingConn, setTestingConn] = useState(false);
  const [connResult, setConnResult] = useState<Record<string, unknown> | null>(null);
  const [migrating, setMigrating] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const [ticking, setTicking] = useState(false);

  const [apiKeyInput, setApiKeyInput] = useState(() => getStoredApiKey() ?? "");
  const [mcpClientTab, setMcpClientTab] = useState<"antigravity" | "claude" | "cursor">("antigravity");
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [probingMcp, setProbingMcp] = useState(false);
  const [mcpProbeOutput, setMcpProbeOutput] = useState<string | null>(null);

  async function runConnectionTest() {
    setTestingConn(true);
    try {
      const res = await apiJson<Record<string, unknown>>("/api/admin/test-connection", {
        method: "POST",
      });
      setConnResult(res);
      toast.success(res.ok ? `Connections verified (${res.latencyMs}ms)` : "Some checks failed");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Connection test failed");
    } finally {
      setTestingConn(false);
    }
  }

  async function runMigration() {
    setMigrating(true);
    try {
      const res = await apiJson<{ ok: boolean; message?: string }>("/api/admin/migrate", {
        method: "POST",
      });
      toast.success(res.message || "V2 migration applied");
      queryClient.invalidateQueries();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Migration failed");
    } finally {
      setMigrating(false);
    }
  }

  async function runBackfill() {
    setBackfilling(true);
    try {
      const res = await apiJson<{ processed: number; inserted: number; done: boolean }>(
        "/api/admin/backfill-post-tags",
        { method: "POST" },
      );
      toast.success(
        `Backfilled ${res.processed} posts (${res.inserted} tags)${res.done ? " — Complete!" : ""}`,
      );
      refetchCron();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Backfill failed");
    } finally {
      setBackfilling(false);
    }
  }

  async function runManualTick() {
    setTicking(true);
    try {
      const res = await apiJson<{ slot: string }>("/api/admin/cron-tick", { method: "POST" });
      toast.success(`Executed cron slot: ${res.slot}`);
      refetchCron();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Manual cron tick failed");
    } finally {
      setTicking(false);
    }
  }

  async function saveLocalKey(e: React.FormEvent) {
    e.preventDefault();
    setStoredApiKey(apiKeyInput);
    try {
      await apiJson("/api/auth/verify", { method: "POST" });
      toast.success("API key verified & stored locally");
      queryClient.invalidateQueries();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "API key rejected by server");
    }
  }

  async function probeMcpServer() {
    setProbingMcp(true);
    try {
      const res = await apiJson<unknown>("/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      setMcpProbeOutput(JSON.stringify(res, null, 2));
      toast.success("MCP Server responded with tools/list");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "MCP probe failed");
    } finally {
      setProbingMcp(false);
    }
  }

  const mcpEndpoint = mcpInfo?.endpoint || resolveApiUrl("/mcp");
  const authHeaderObj = mcpInfo?.requiresApiKey
    ? { Authorization: `Bearer ${getStoredApiKey() || "<YOUR_ADMIN_API_KEY>"}` }
    : undefined;

  const mcpSnippet = JSON.stringify(
    mcpClientTab === "antigravity"
      ? {
          mcpServers: {
            feedforge: {
              serverUrl: mcpEndpoint,
              ...(authHeaderObj ? { headers: authHeaderObj } : {}),
            },
          },
        }
      : {
          mcpServers: {
            feedforge: {
              url: mcpEndpoint,
              ...(authHeaderObj ? { headers: authHeaderObj } : {}),
            },
          },
        },
    null,
    2,
  );

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Infrastructure & Agents"
        title="Settings, D1 Budget & MCP Hub"
        description="Inspect Cloudflare Worker secrets, trigger D1 migrations/backfills, configure browser auth keys, and connect external AI agents via remote MCP."
      />

      <Tabs defaultValue="infra" className="w-full">
        <TabsList className="grid w-full grid-cols-4 max-w-2xl">
          <TabsTrigger value="infra">Environment &amp; DB</TabsTrigger>
          <TabsTrigger value="mcp">MCP Server</TabsTrigger>
          <TabsTrigger value="security">Auth &amp; XRPC</TabsTrigger>
          <TabsTrigger value="webhooks">Webhooks</TabsTrigger>
        </TabsList>

        <TabsContent value="infra" className="mt-5 space-y-6">
          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <Server className="h-4 w-4 text-primary" />
                  Worker Environment &amp; Identity
                </CardTitle>
                <CardDescription>Dynamically read from Cloudflare Worker bindings (no hardcoded credentials)</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3 text-xs">
                {[
                  { key: "FEEDGEN_HOSTNAME", ok: config?.FEEDGEN_HOSTNAME, val: config?.hostname },
                  { key: "FEEDGEN_PUBLISHER_DID", ok: config?.FEEDGEN_PUBLISHER_DID, val: config?.publisherDid },
                  { key: "BLUESKY_HANDLE", ok: config?.BLUESKY_HANDLE, val: config?.handle },
                  { key: "BLUESKY_APP_PASSWORD", ok: config?.BLUESKY_APP_PASSWORD, val: config?.BLUESKY_APP_PASSWORD ? "Configured (hidden)" : null },
                  { key: "ADMIN_API_KEY", ok: config?.ADMIN_API_KEY, val: config?.ADMIN_API_KEY ? "Protected" : "Open (optional)" },
                ].map((row) => (
                  <div key={row.key} className="flex items-center justify-between rounded-lg border px-3 py-2">
                    <span className="font-mono font-medium">{row.key}</span>
                    <div className="flex items-center gap-2">
                      {row.val && <span className="font-mono text-muted-foreground truncate max-w-[180px]">{row.val}</span>}
                      {row.ok ? (
                        <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />
                      ) : (
                        <XCircle className="h-4 w-4 text-muted-foreground/50 shrink-0" />
                      )}
                    </div>
                  </div>
                ))}

                <div className="flex flex-wrap gap-2 pt-2">
                  <Button size="sm" variant="outline" onClick={runConnectionTest} disabled={testingConn} className="gap-1.5">
                    {testingConn ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Activity className="h-3.5 w-3.5" />}
                    Test Live Connections
                  </Button>
                </div>

                {connResult && (
                  <pre className="mt-2 rounded-lg bg-muted p-3 font-mono text-[11px] overflow-x-auto">
                    {JSON.stringify(connResult, null, 2)}
                  </pre>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <Database className="h-4 w-4 text-primary" />
                  D1 Optimization &amp; Cron Controls
                </CardTitle>
                <CardDescription>
                  Manage normalized tag indexes (`post_tags`), free-tier counters, and single-cron scheduling.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4 text-xs">
                <div className="grid grid-cols-2 gap-3">
                  <div className="rounded-lg border bg-muted/30 p-3">
                    <div className="font-mono text-lg font-bold tabular-nums">
                      {formatCompact(budget?.today?.rowsRead ?? 0)}
                    </div>
                    <div className="text-muted-foreground">Reads Today ({budget?.today?.readPct ?? 0}% of 5M)</div>
                  </div>
                  <div className="rounded-lg border bg-muted/30 p-3">
                    <div className="font-mono text-lg font-bold tabular-nums">
                      {formatCompact(budget?.today?.rowsWritten ?? 0)}
                    </div>
                    <div className="text-muted-foreground">Writes Today ({budget?.today?.writePct ?? 0}% of 100K)</div>
                  </div>
                </div>

                <div className="space-y-1.5 rounded-lg border p-3 font-mono">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Last Cron Tick</span>
                    <span>{cronHealth?.lastCronTick ? timeAgo(cronHealth.lastCronTick) : "never"}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Last Executed Slot</span>
                    <span>{cronHealth?.lastSlot ?? "—"}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Jetstream Indexed</span>
                    <span>{cronHealth?.jetstream?.lastIndexed ?? 0} posts / {cronHealth?.jetstream?.lastEvents ?? 0} ev</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Post Tags Backfill</span>
                    <span>{cronHealth?.backfillCursor || "pending"}</span>
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  <Button size="sm" onClick={runMigration} disabled={migrating} className="gap-1.5">
                    {migrating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Wrench className="h-3.5 w-3.5" />}
                    Apply V2 Migration
                  </Button>
                  <Button size="sm" variant="outline" onClick={runBackfill} disabled={backfilling} className="gap-1.5">
                    {backfilling ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                    Backfill `post_tags`
                  </Button>
                  <Button size="sm" variant="secondary" onClick={runManualTick} disabled={ticking} className="gap-1.5">
                    {ticking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                    Run Single Cron Tick
                  </Button>
                </div>
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        <TabsContent value="mcp" className="mt-5 space-y-6">
          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <Bot className="h-4 w-4 text-primary" />
                  Remote Streamable HTTP MCP Server
                </CardTitle>
                <CardDescription>
                  Connect AI assistants directly to manage feeds, rules, Starter Packs, publishing, and D1 budgets.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">MCP Endpoint URL</div>
                  <div className="flex items-center gap-2">
                    <Input readOnly value={mcpEndpoint} className="font-mono text-xs" />
                    <Button
                      variant="outline"
                      size="icon"
                      onClick={() => {
                        navigator.clipboard.writeText(mcpEndpoint);
                        toast.success("MCP URL copied");
                      }}
                    >
                      <Copy className="h-4 w-4" />
                    </Button>
                  </div>
                </div>

                <div className="flex items-center justify-between">
                  <div className="flex gap-1 rounded-lg border bg-muted/40 p-0.5 text-xs">
                    {(["antigravity", "claude", "cursor"] as const).map((tab) => (
                      <button
                        key={tab}
                        type="button"
                        onClick={() => setMcpClientTab(tab)}
                        className={`rounded-md px-2.5 py-1 capitalize ${
                          mcpClientTab === tab ? "bg-card font-medium shadow-xs" : "text-muted-foreground"
                        }`}
                      >
                        {tab}
                      </button>
                    ))}
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 gap-1 text-xs"
                    onClick={() => {
                      navigator.clipboard.writeText(mcpSnippet);
                      setCopiedMcp(true);
                      toast.success("MCP config copied");
                      setTimeout(() => setCopiedMcp(false), 1800);
                    }}
                  >
                    {copiedMcp ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                    Copy JSON
                  </Button>
                </div>

                <pre className="rounded-xl border bg-muted/50 p-3 font-mono text-xs overflow-x-auto">
                  {mcpSnippet}
                </pre>

                <div className="flex items-center gap-2">
                  <Button size="sm" variant="secondary" onClick={probeMcpServer} disabled={probingMcp} className="gap-1.5">
                    {probingMcp ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                    Probe Live MCP (`tools/list`)
                  </Button>
                </div>

                {mcpProbeOutput && (
                  <pre className="max-h-56 overflow-y-auto rounded-lg border bg-muted p-3 font-mono text-[11px]">
                    {mcpProbeOutput}
                  </pre>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">
                  Available MCP Tools ({mcpInfo?.tools?.length ?? 11})
                </CardTitle>
                <CardDescription>Tools exposed over JSON-RPC 2.0 at `/mcp`</CardDescription>
              </CardHeader>
              <CardContent className="space-y-2 max-h-[32rem] overflow-y-auto">
                {(mcpInfo?.tools ?? []).map((t) => (
                  <div key={t.name} className="rounded-lg border p-3 text-xs space-y-1">
                    <div className="font-mono font-semibold text-primary">{t.name}</div>
                    <p className="text-muted-foreground">{t.description}</p>
                  </div>
                ))}
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        <TabsContent value="security" className="mt-5 grid gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <KeyRound className="h-4 w-4 text-primary" />
                Admin API Key (Browser Session)
              </CardTitle>
              <CardDescription>
                Set <code className="font-mono">wrangler secret put ADMIN_API_KEY</code> on the Worker to protect `/api/*` and `/mcp`.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <form onSubmit={saveLocalKey} className="space-y-3">
                <Input
                  type="password"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder="Enter your Bearer / X-API-Key..."
                />
                <div className="flex gap-2">
                  <Button type="submit" size="sm" className="gap-1.5">
                    <ShieldCheck className="h-3.5 w-3.5" /> Save &amp; Verify Key
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      clearStoredApiKey();
                      setApiKeyInput("");
                      toast.info("Cleared stored API key");
                    }}
                  >
                    Clear Key
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Public ATProto XRPC Endpoints</CardTitle>
              <CardDescription>Used by Bluesky AppView (always open without API key)</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2 text-xs font-mono">
              {[
                "/.well-known/did.json",
                "/xrpc/app.bsky.feed.describeFeedGenerator",
                "/xrpc/app.bsky.feed.getFeedSkeleton",
                "/xrpc/app.bsky.feed.sendInteractions",
              ].map((ep) => (
                <div key={ep} className="flex items-center justify-between rounded-lg border px-3 py-2">
                  <span>{ep}</span>
                  <Badge variant="outline">Public</Badge>
                </div>
              ))}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="webhooks" className="mt-5">
          <WebhookNotifications />
        </TabsContent>
      </Tabs>
    </div>
  );
}
