import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { KeyRound, ShieldCheck, Loader2, AlertCircle } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  clearStoredApiKey,
  getStoredApiKey,
  resolveApiUrl,
  setStoredApiKey,
} from "@/lib/auth";

export default function ApiKeyGate() {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [apiKey, setApiKey] = useState(() => getStoredApiKey() ?? "");
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onAuthRequired = () => setOpen(true);
    window.addEventListener("feedforge:auth-required", onAuthRequired);

    // Light startup probe: only opens gate if ADMIN_API_KEY is required and local key fails
    fetch(resolveApiUrl("/api/auth/status"))
      .then((r) => (r.ok ? r.json() : null))
      .then(async (data: { authRequired?: boolean } | null) => {
        if (!data?.authRequired) return;
        const stored = getStoredApiKey();
        if (!stored) {
          setOpen(true);
          return;
        }
        const check = await fetch(resolveApiUrl("/api/auth/verify"), {
          method: "POST",
          headers: { Authorization: `Bearer ${stored}` },
        });
        if (check.status === 401) {
          clearStoredApiKey();
          setOpen(true);
        }
      })
      .catch(() => {});

    return () => window.removeEventListener("feedforge:auth-required", onAuthRequired);
  }, []);

  async function handleVerify(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = apiKey.trim();
    if (!trimmed) {
      setError("Enter your ADMIN_API_KEY secret");
      return;
    }
    setVerifying(true);
    setError(null);
    try {
      const res = await fetch(resolveApiUrl("/api/auth/verify"), {
        method: "POST",
        headers: { Authorization: `Bearer ${trimmed}` },
      });
      if (!res.ok) {
        setError(res.status === 401 ? "Invalid API key — check ADMIN_API_KEY secret." : `HTTP ${res.status}`);
        return;
      }
      setStoredApiKey(trimmed);
      setOpen(false);
      await queryClient.invalidateQueries();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to verify key");
    } finally {
      setVerifying(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="h-5 w-5 text-primary" />
            Admin API Key Required
          </DialogTitle>
          <DialogDescription>
            This FeedForge worker is protected by <code className="font-mono text-xs">ADMIN_API_KEY</code>.
            Enter your key once to authenticate dashboard &amp; MCP requests from this browser.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleVerify} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="admin-api-key">Bearer / X-API-Key</Label>
            <Input
              id="admin-api-key"
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="Paste ADMIN_API_KEY..."
              autoFocus
            />
          </div>
          {error && (
            <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          <DialogFooter>
            <Button type="submit" disabled={verifying} className="w-full gap-2">
              {verifying ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Verifying...
                </>
              ) : (
                <>
                  <ShieldCheck className="h-4 w-4" />
                  Unlock FeedForge
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
