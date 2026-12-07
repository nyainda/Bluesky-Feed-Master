import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertCircle,
  AtSign,
  KeyRound,
  Loader2,
  ShieldCheck,
  UserPlus,
  Users,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  apiJson,
  clearStoredApiKey,
  getStoredApiKey,
  resolveApiUrl,
  setStoredApiKey,
} from "@/lib/auth";

interface AuthResponse {
  ok?: boolean;
  sessionToken?: string;
  tenant?: {
    displayName: string;
    slug: string;
    bskyHandle?: string | null;
  };
}

export default function ApiKeyGate() {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"bluesky" | "account" | "key">("bluesky");
  const [accountMode, setAccountMode] = useState<"login" | "register">("login");

  // Bluesky Sign In
  const [bskyHandle, setBskyHandle] = useState("");
  const [bskyAppPassword, setBskyAppPassword] = useState("");

  // Email / Slug Workspace Account
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");

  // Admin Key / Scoped API Token
  const [apiKey, setApiKey] = useState(() => getStoredApiKey() ?? "");

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onAuthRequired = () => setOpen(true);
    const onOpenAuth = () => {
      setError(null);
      setOpen(true);
    };
    window.addEventListener("feedforge:auth-required", onAuthRequired);
    window.addEventListener("feedforge:open-auth", onOpenAuth);

    fetch(resolveApiUrl("/api/auth/session"), {
      headers: getStoredApiKey() ? { Authorization: `Bearer ${getStoredApiKey()}` } : undefined,
    })
      .then(async (r) => {
        if (r.ok) return r.json();
        if (r.status === 404) {
          // Graceful fallback when frontend deploys ahead of V3 worker
          const legacy = await fetch(resolveApiUrl("/api/auth/status"));
          if (!legacy.ok) return null;
          const legacyData = (await legacy.json()) as { authRequired?: boolean };
          return { authRequired: legacyData.authRequired, authenticated: !legacyData.authRequired };
        }
        return null;
      })
      .then((data: { authenticated?: boolean; authRequired?: boolean } | null) => {
        if (!data) return;
        if (data.authRequired && !data.authenticated) {
          clearStoredApiKey();
          setOpen(true);
        }
      })
      .catch(() => {});

    return () => {
      window.removeEventListener("feedforge:auth-required", onAuthRequired);
      window.removeEventListener("feedforge:open-auth", onOpenAuth);
    };
  }, []);

  async function finishAuth(token: string, label: string) {
    setStoredApiKey(token);
    setOpen(false);
    setError(null);
    await queryClient.invalidateQueries();
    toast.success(`Signed in as ${label}`);
  }

  async function handleBlueskyLogin(e: React.FormEvent) {
    e.preventDefault();
    if (!bskyHandle.trim() || !bskyAppPassword.trim()) {
      setError("Enter both your Bluesky handle and an App Password");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await apiJson<AuthResponse>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({
          bskyHandle: bskyHandle.trim(),
          bskyAppPassword: bskyAppPassword.trim(),
        }),
      });
      if (res.sessionToken) {
        await finishAuth(res.sessionToken, res.tenant?.bskyHandle ? `@${res.tenant.bskyHandle}` : bskyHandle);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Bluesky authentication failed");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleAccountAuth(e: React.FormEvent) {
    e.preventDefault();
    if (!identifier.trim() || !password) {
      setError("Email / workspace handle and password are required");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const endpoint = accountMode === "register" ? "/api/auth/register" : "/api/auth/login";
      const payload =
        accountMode === "register"
          ? {
              email: identifier.trim(),
              password,
              displayName: displayName.trim() || undefined,
            }
          : {
              identifier: identifier.trim(),
              password,
            };
      const res = await apiJson<AuthResponse>(endpoint, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (res.sessionToken) {
        await finishAuth(res.sessionToken, res.tenant?.displayName ?? identifier.trim());
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleKeyVerify(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = apiKey.trim();
    if (!trimmed) {
      setError("Enter an ADMIN_API_KEY or ff_tok_... token");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(resolveApiUrl("/api/auth/session"), {
        headers: { Authorization: `Bearer ${trimmed}` },
      });
      const data = (await res.json()) as {
        authenticated?: boolean;
        tenant?: { displayName?: string };
      };
      if (!res.ok || !data.authenticated) {
        setError("Token or API key rejected — check ADMIN_API_KEY or scoped token.");
        return;
      }
      await finishAuth(trimmed, data.tenant?.displayName ?? "API Key");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to verify key");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-primary" />
            FeedForge V3 Sign In &amp; Workspaces
          </DialogTitle>
          <DialogDescription>
            Sign in with your Bluesky App Password (creates your own isolated feeds &amp; MCP vault), workspace email, or an API key.
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={tab}
          onValueChange={(v) => {
            setTab(v as "bluesky" | "account" | "key");
            setError(null);
          }}
        >
          <TabsList className="grid w-full grid-cols-3">
            <TabsTrigger value="bluesky" className="gap-1 text-xs">
              <AtSign className="h-3.5 w-3.5" /> Bluesky
            </TabsTrigger>
            <TabsTrigger value="account" className="gap-1 text-xs">
              <Users className="h-3.5 w-3.5" /> Account
            </TabsTrigger>
            <TabsTrigger value="key" className="gap-1 text-xs">
              <KeyRound className="h-3.5 w-3.5" /> Token / Key
            </TabsTrigger>
          </TabsList>

          <TabsContent value="bluesky" className="mt-4">
            <form onSubmit={handleBlueskyLogin} className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="bsky-login-handle">Bluesky Handle</Label>
                <Input
                  id="bsky-login-handle"
                  value={bskyHandle}
                  onChange={(e) => setBskyHandle(e.target.value)}
                  placeholder="you.bsky.social"
                  autoFocus
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="bsky-login-pw">App Password (never your main password)</Label>
                <Input
                  id="bsky-login-pw"
                  type="password"
                  value={bskyAppPassword}
                  onChange={(e) => setBskyAppPassword(e.target.value)}
                  placeholder="xxxx-xxxx-xxxx-xxxx"
                />
              </div>
              {error && (
                <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}
              <DialogFooter>
                <Button type="submit" disabled={submitting} className="w-full gap-2">
                  {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <AtSign className="h-4 w-4" />}
                  Continue with Bluesky
                </Button>
              </DialogFooter>
            </form>
          </TabsContent>

          <TabsContent value="account" className="mt-4">
            <form onSubmit={handleAccountAuth} className="space-y-3">
              <div className="flex gap-1.5 rounded-lg bg-muted p-1">
                <button
                  type="button"
                  onClick={() => setAccountMode("login")}
                  className={`flex-1 rounded-md py-1 text-xs font-medium transition-colors ${
                    accountMode === "login" ? "bg-background shadow-sm" : "text-muted-foreground"
                  }`}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  onClick={() => setAccountMode("register")}
                  className={`flex-1 rounded-md py-1 text-xs font-medium transition-colors ${
                    accountMode === "register" ? "bg-background shadow-sm" : "text-muted-foreground"
                  }`}
                >
                  Create Workspace
                </button>
              </div>
              {accountMode === "register" && (
                <div className="space-y-1.5">
                  <Label htmlFor="acc-name">Workspace / Display Name</Label>
                  <Input
                    id="acc-name"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="My Studio"
                  />
                </div>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="acc-email">
                  {accountMode === "register" ? "Email Address" : "Email or Workspace Slug"}
                </Label>
                <Input
                  id="acc-email"
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  placeholder="you@domain.com"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="acc-password">Password (min 8 chars)</Label>
                <Input
                  id="acc-password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                />
              </div>
              {error && (
                <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}
              <DialogFooter>
                <Button type="submit" disabled={submitting} className="w-full gap-2">
                  {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <UserPlus className="h-4 w-4" />}
                  {accountMode === "register" ? "Create Workspace & Sign In" : "Sign In"}
                </Button>
              </DialogFooter>
            </form>
          </TabsContent>

          <TabsContent value="key" className="mt-4">
            <form onSubmit={handleKeyVerify} className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="admin-api-key">Admin Key or Scoped Token</Label>
                <Input
                  id="admin-api-key"
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="ADMIN_API_KEY or ff_tok_..."
                />
              </div>
              {error && (
                <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}
              <DialogFooter>
                <Button type="submit" disabled={submitting} className="w-full gap-2">
                  {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
                  Authenticate with Token
                </Button>
              </DialogFooter>
            </form>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
