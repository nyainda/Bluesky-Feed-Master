import { Link } from "wouter";
import { AlertTriangle, RefreshCw, Settings } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

interface ApiErrorAlertProps {
  title?: string;
  error: unknown;
  onRetry?: () => void;
  retrying?: boolean;
}

function extractErrorMessage(err: unknown): string {
  if (!err) return "Request failed";
  if (err instanceof Error) {
    const anyErr = err as Error & { data?: { error?: string; message?: string }; status?: number };
    const detail = anyErr.data?.message || anyErr.data?.error;
    if (detail) return `${anyErr.status ? `HTTP ${anyErr.status}: ` : ""}${detail}`;
    return anyErr.message || "Request failed";
  }
  return String(err);
}

export default function ApiErrorAlert({
  title = "Unable to load data from Cloudflare Worker",
  error,
  onRetry,
  retrying,
}: ApiErrorAlertProps) {
  const msg = extractErrorMessage(error);
  const isD1Limit =
    msg.toLowerCase().includes("exceeded d1") ||
    msg.includes("7500") ||
    msg.includes("500");

  return (
    <Card className="border-amber-500/40 bg-amber-500/10">
      <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" />
          <div className="space-y-1 text-xs">
            <div className="text-sm font-semibold text-foreground">{title}</div>
            <p className="text-muted-foreground leading-relaxed">
              {isD1Limit
                ? "Your feeds and data are still stored safely in D1. The backend returned HTTP 500 — typically because Cloudflare D1 hit the free-tier 5M daily row-read limit (resets at 00:00 UTC) or the updated V2 Worker + migration hasn't been deployed yet."
                : msg}
            </p>
            <div className="font-mono text-[11px] text-amber-600 dark:text-amber-400 break-all">
              {msg}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 shrink-0">
          {onRetry && (
            <Button size="sm" variant="outline" onClick={onRetry} disabled={retrying} className="gap-1.5">
              <RefreshCw className={`h-3.5 w-3.5 ${retrying ? "animate-spin" : ""}`} />
              Retry
            </Button>
          )}
          <Button size="sm" variant="secondary" asChild className="gap-1.5">
            <Link href="/settings">
              <Settings className="h-3.5 w-3.5" />
              Diagnostics &amp; Migration
            </Link>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
