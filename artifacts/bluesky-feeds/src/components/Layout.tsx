import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { useTheme } from "next-themes";
import {
  getGetAuthSessionQueryKey,
  getGetStatsPulseQueryKey,
  getListFeedsQueryKey,
  useGetAuthSession,
  useGetStatsPulse,
  useListFeeds,
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  BarChart3,
  Bell,
  Compass,
  Cpu,
  Database,
  FileText,
  Flame,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  PenSquare,
  Radio,
  Search,
  Settings,
  Share2,
  Sliders,
  Sparkles,
  Sun,
  UserCheck,
  Users,
  X,
} from "lucide-react";
import { apiJson, clearStoredApiKey } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { cn } from "@/lib/utils";
import { formatCompact, timeAgo } from "@/lib/format";

interface NavItem {
  label: string;
  href: string;
  icon: typeof LayoutDashboard;
  badge?: number;
}

export default function Layout({ children }: { children: ReactNode }) {
  const [location, navigate] = useLocation();
  const { theme, setTheme } = useTheme();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);

  // Single consolidated 60-second pulse poll replaces multiple redundant polling timers
  const { data: pulse } = useGetStatsPulse({
    query: {
      queryKey: getGetStatsPulseQueryKey(),
      refetchInterval: 60_000,
      staleTime: 45_000,
    },
  });

  const { data: feeds } = useListFeeds({
    query: { queryKey: getListFeedsQueryKey(), staleTime: 60_000 },
  });

  const queryClient = useQueryClient();
  const { data: session } = useGetAuthSession({
    query: { queryKey: getGetAuthSessionQueryKey(), staleTime: 60_000 },
  });

  async function handleSignOut() {
    await apiJson("/api/auth/logout", { method: "POST" }).catch(() => {});
    clearStoredApiKey();
    await queryClient.invalidateQueries();
  }

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", down);
    return () => window.removeEventListener("keydown", down);
  }, []);

  const unreadCount = pulse?.unreadCount ?? 0;
  const cronHealthy = pulse?.cron?.isHealthy ?? false;
  const jetstreamActive = pulse?.cron?.active ?? false;
  const readPct = pulse?.budget?.readPct ?? 0;
  const writePct = pulse?.budget?.writePct ?? 0;
  const rowsReadToday = pulse?.budget?.rowsRead ?? 0;
  const rowsWrittenToday = pulse?.budget?.rowsWritten ?? 0;

  const navGroups = useMemo(
    () => [
      {
        title: "Overview",
        items: [
          { label: "Command Center", href: "/", icon: LayoutDashboard },
          { label: "Analytics", href: "/analytics", icon: BarChart3 },
          { label: "Post Stream", href: "/posts", icon: FileText },
        ] as NavItem[],
      },
      {
        title: "Algorithms",
        items: [
          { label: "Feed Studio", href: "/feeds", icon: Sliders, badge: feeds?.length },
        ] as NavItem[],
      },
      {
        title: "Publishing & Growth",
        items: [
          { label: "Compose & Queue", href: "/compose", icon: PenSquare },
          { label: "Audience & Packs", href: "/audience", icon: Users },
          { label: "Notifications", href: "/notifications", icon: Bell, badge: unreadCount },
          { label: "Reach & Amplify", href: "/reach", icon: Share2 },
        ] as NavItem[],
      },
      {
        title: "Infrastructure",
        items: [{ label: "Settings & MCP", href: "/settings", icon: Settings }] as NavItem[],
      },
    ],
    [feeds?.length, unreadCount],
  );

  const isActive = (href: string) =>
    href === "/" ? location === "/" : location === href || location.startsWith(`${href}/`);

  const budgetColor =
    readPct >= 85 || writePct >= 85
      ? "bg-rose-500"
      : readPct >= 55 || writePct >= 55
        ? "bg-amber-500"
        : "bg-emerald-500";

  const sidebarContent = (
    <div className="flex h-full flex-col">
      {/* Brand header */}
      <div className="flex items-center justify-between border-b border-border/60 px-4 py-4">
        <Link href="/" onClick={() => setMobileOpen(false)} className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-sky-500 via-blue-600 to-indigo-600 text-white shadow-md shadow-blue-500/20">
            <Flame className="h-5 w-5" />
          </div>
          <div className="leading-tight">
            <div className="flex items-center gap-1.5 font-display text-sm font-bold tracking-tight">
              FeedForge
              <span className="rounded bg-primary/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-primary">
                V3
              </span>
            </div>
            <p className="text-[11px] text-muted-foreground">ATProto Studio</p>
          </div>
        </Link>
        <Button
          variant="ghost"
          size="icon"
          className="lg:hidden"
          onClick={() => setMobileOpen(false)}
          aria-label="Close navigation"
        >
          <X className="h-4 w-4" />
        </Button>
      </div>

      {/* Navigation groups */}
      <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-4">
        {navGroups.map((group) => (
          <div key={group.title} className="space-y-1">
            <div className="px-2.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/80">
              {group.title}
            </div>
            {group.items.map((item) => {
              const Icon = item.icon;
              const active = isActive(item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={() => setMobileOpen(false)}
                  className={cn(
                    "group flex items-center justify-between rounded-lg px-2.5 py-2 text-sm font-medium transition-colors",
                    active
                      ? "bg-primary/12 text-primary"
                      : "text-muted-foreground hover:bg-muted/70 hover:text-foreground",
                  )}
                >
                  <span className="flex items-center gap-2.5">
                    <Icon
                      className={cn(
                        "h-4 w-4 transition-colors",
                        active ? "text-primary" : "text-muted-foreground group-hover:text-foreground",
                      )}
                    />
                    {item.label}
                  </span>
                  {item.badge !== undefined && item.badge > 0 && (
                    <span
                      className={cn(
                        "rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums",
                        item.href === "/notifications"
                          ? "bg-primary text-primary-foreground"
                          : "bg-muted text-muted-foreground",
                      )}
                    >
                      {item.badge > 99 ? "99+" : item.badge}
                    </span>
                  )}
                </Link>
              );
            })}
          </div>
        ))}

        {/* Quick feed jump list */}
        {feeds && feeds.length > 0 && (
          <div className="space-y-1 border-t border-border/50 pt-4">
            <div className="px-2.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/80">
              Active Feeds
            </div>
            <div className="space-y-0.5">
              {feeds.slice(0, 6).map((feed) => {
                const href = `/feeds/${feed.id}`;
                const active = location === href;
                return (
                  <Link
                    key={feed.id}
                    href={href}
                    onClick={() => setMobileOpen(false)}
                    className={cn(
                      "flex items-center justify-between rounded-md px-2.5 py-1.5 text-xs transition-colors",
                      active
                        ? "bg-accent font-medium text-accent-foreground"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    )}
                  >
                    <span className="flex items-center gap-2 truncate">
                      <span
                        className={cn(
                          "h-1.5 w-1.5 shrink-0 rounded-full",
                          feed.isActive ? "bg-emerald-500" : "bg-muted-foreground/40",
                        )}
                      />
                      <span className="truncate">{feed.displayName}</span>
                    </span>
                    <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                      {formatCompact(feed.postCount)}
                    </span>
                  </Link>
                );
              })}
            </div>
          </div>
        )}
      </nav>

      {/* D1 Budget + Cron status card in sidebar footer */}
      <div className="border-t border-border/60 p-3">
        <Link
          href="/settings"
          onClick={() => setMobileOpen(false)}
          className="block rounded-xl border border-border/70 bg-muted/40 p-3 transition-colors hover:border-primary/40 hover:bg-muted/70"
        >
          <div className="mb-2 flex items-center justify-between text-xs">
            <span className="flex items-center gap-1.5 font-medium text-foreground">
              <Database className="h-3.5 w-3.5 text-primary" />
              D1 Daily Guard
            </span>
            <span
              className={cn(
                "flex items-center gap-1 font-mono text-[10px] font-medium",
                cronHealthy && jetstreamActive ? "text-emerald-500" : "text-amber-500",
              )}
            >
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  cronHealthy && jetstreamActive ? "bg-emerald-500 animate-pulse" : "bg-amber-500",
                )}
              />
              {cronHealthy ? "Live" : "Idle"}
            </span>
          </div>
          <div className="space-y-1.5">
            <div>
              <div className="mb-1 flex justify-between font-mono text-[10px] text-muted-foreground tabular-nums">
                <span>Reads: {formatCompact(rowsReadToday)} / 5M</span>
                <span>{readPct}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-border">
                <div
                  className={cn("h-full transition-all", budgetColor)}
                  style={{ width: `${Math.max(2, Math.min(100, readPct))}%` }}
                />
              </div>
            </div>
            <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground tabular-nums">
              <span>Writes: {formatCompact(rowsWrittenToday)} / 100K</span>
              <span>{writePct}%</span>
            </div>
          </div>
        </Link>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-background text-foreground flex">
      {/* Desktop Rail */}
      <aside className="hidden lg:flex lg:w-64 lg:flex-col lg:fixed lg:inset-y-0 border-r border-border/70 bg-card/80 backdrop-blur-xl z-30">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/50 backdrop-blur-xs"
            onClick={() => setMobileOpen(false)}
          />
          <aside className="relative z-10 w-72 max-w-[85vw] bg-card border-r border-border shadow-2xl">
            {sidebarContent}
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex flex-1 flex-col lg:pl-64 min-w-0">
        {/* Top Command Header */}
        <header className="sticky top-0 z-20 flex h-14 items-center justify-between gap-3 border-b border-border/70 bg-background/85 px-4 backdrop-blur-md sm:px-6">
          <div className="flex items-center gap-2.5 min-w-0">
            <Button
              variant="ghost"
              size="icon"
              className="lg:hidden shrink-0"
              onClick={() => setMobileOpen(true)}
              aria-label="Open menu"
            >
              <Menu className="h-5 w-5" />
            </Button>
            <Button
              variant="outline"
              onClick={() => setCmdOpen(true)}
              className="h-9 w-full max-w-xs justify-between gap-3 border-border/80 bg-card/70 px-3 text-xs text-muted-foreground hover:text-foreground"
            >
              <span className="flex items-center gap-2 truncate">
                <Search className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">Search feeds, pages, tools...</span>
              </span>
              <kbd className="hidden sm:inline-flex items-center rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px]">
                Ctrl K
              </kbd>
            </Button>
          </div>

          <div className="flex items-center gap-2">
            {/* Multi-tenant Workspace Switcher */}
            <button
              type="button"
              onClick={() => window.dispatchEvent(new CustomEvent("feedforge:open-auth"))}
              className="hidden sm:flex items-center gap-1.5 rounded-full border border-border/80 bg-card px-2.5 py-1 text-xs text-muted-foreground hover:border-primary/40 hover:text-foreground transition-colors"
              title="Switch workspace account or sign in"
            >
              <UserCheck className="h-3.5 w-3.5 text-primary" />
              <span className="max-w-[130px] truncate font-medium text-foreground">
                {session?.tenant?.bskyHandle
                  ? `@${session.tenant.bskyHandle}`
                  : session?.tenant?.displayName ?? "Sign In"}
              </span>
            </button>
            {session?.authenticated && (
              <Button
                variant="ghost"
                size="icon"
                className="hidden sm:inline-flex h-8 w-8 text-muted-foreground hover:text-rose-500"
                onClick={handleSignOut}
                title="Sign out"
                aria-label="Sign out"
              >
                <LogOut className="h-3.5 w-3.5" />
              </Button>
            )}

            {/* Live Cron Tick Pill */}
            <Link
              href="/settings"
              className="hidden md:flex items-center gap-2 rounded-full border border-border/80 bg-card px-3 py-1 text-xs text-muted-foreground hover:border-primary/40 hover:text-foreground transition-colors"
              title={
                pulse?.cron?.lastCronTick
                  ? `Last slot: ${pulse.cron.lastSlot ?? "unknown"} (${timeAgo(pulse.cron.lastCronTick)})`
                  : "Cron health & budget"
              }
            >
              <Radio
                className={cn(
                  "h-3.5 w-3.5",
                  cronHealthy ? "text-emerald-500" : "text-amber-500",
                )}
              />
              <span className="font-mono text-[11px] tabular-nums">
                {pulse?.cron?.lastCronTick ? timeAgo(pulse.cron.lastCronTick) : "Cron idle"}
              </span>
            </Link>

            <Button
              variant="outline"
              size="icon"
              className="h-9 w-9"
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
              aria-label="Toggle color theme"
            >
              <Sun className="h-4 w-4 rotate-0 scale-100 transition-all dark:-rotate-90 dark:scale-0" />
              <Moon className="absolute h-4 w-4 rotate-90 scale-0 transition-all dark:rotate-0 dark:scale-100" />
            </Button>

            <Button size="sm" asChild className="h-9 gap-1.5 shadow-sm">
              <Link href="/compose">
                <PenSquare className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Compose</span>
              </Link>
            </Button>
          </div>
        </header>

        {/* Page body */}
        <main className="flex-1 px-4 py-6 sm:px-6 lg:px-8 pb-24 lg:pb-10 max-w-7xl w-full mx-auto">
          {children}
        </main>
      </div>

      {/* Mobile Bottom Dock */}
      <nav className="fixed bottom-0 inset-x-0 z-20 flex items-center justify-around border-t border-border bg-card/95 backdrop-blur-lg py-1.5 lg:hidden">
        {[
          { label: "Home", href: "/", icon: LayoutDashboard },
          { label: "Feeds", href: "/feeds", icon: Sliders },
          { label: "Compose", href: "/compose", icon: PenSquare },
          { label: "Audience", href: "/audience", icon: Users },
          { label: "Settings", href: "/settings", icon: Cpu },
        ].map((tab) => {
          const Icon = tab.icon;
          const active = isActive(tab.href);
          return (
            <Link
              key={tab.href}
              href={tab.href}
              className={cn(
                "flex flex-col items-center gap-0.5 px-2.5 py-1 text-[10px] font-medium",
                active ? "text-primary" : "text-muted-foreground",
              )}
            >
              <Icon className="h-4 w-4" />
              {tab.label}
            </Link>
          );
        })}
      </nav>

      {/* Global Command Palette (Ctrl/Cmd + K) */}
      <CommandDialog open={cmdOpen} onOpenChange={setCmdOpen}>
        <CommandInput placeholder="Jump to feed, page, or action..." />
        <CommandList>
          <CommandEmpty>No matches found.</CommandEmpty>
          <CommandGroup heading="Workspace">
            <CommandItem onSelect={() => { setCmdOpen(false); navigate("/"); }}>
              <LayoutDashboard className="mr-2 h-4 w-4" />
              Command Center
            </CommandItem>
            <CommandItem onSelect={() => { setCmdOpen(false); navigate("/feeds"); }}>
              <Sliders className="mr-2 h-4 w-4" />
              Feed Studio
            </CommandItem>
            <CommandItem onSelect={() => { setCmdOpen(false); navigate("/compose"); }}>
              <PenSquare className="mr-2 h-4 w-4" />
              Compose Post / Thread
            </CommandItem>
            <CommandItem onSelect={() => { setCmdOpen(false); navigate("/audience"); }}>
              <Compass className="mr-2 h-4 w-4" />
              Audience &amp; Starter Packs
            </CommandItem>
            <CommandItem onSelect={() => { setCmdOpen(false); navigate("/analytics"); }}>
              <Activity className="mr-2 h-4 w-4" />
              Analytics &amp; D1 Telemetry
            </CommandItem>
            <CommandItem onSelect={() => { setCmdOpen(false); navigate("/posts"); }}>
              <FileText className="mr-2 h-4 w-4" />
              Post Stream Explorer
            </CommandItem>
            <CommandItem onSelect={() => { setCmdOpen(false); navigate("/settings"); }}>
              <Sparkles className="mr-2 h-4 w-4" />
              MCP Server &amp; Settings
            </CommandItem>
          </CommandGroup>
          {feeds && feeds.length > 0 && (
            <>
              <CommandSeparator />
              <CommandGroup heading="Custom Feeds">
                {feeds.map((f) => (
                  <CommandItem
                    key={f.id}
                    onSelect={() => {
                      setCmdOpen(false);
                      navigate(`/feeds/${f.id}`);
                    }}
                  >
                    <Flame className="mr-2 h-4 w-4 text-primary" />
                    <span>{f.displayName}</span>
                    <span className="ml-auto font-mono text-xs text-muted-foreground">
                      /{f.recordName}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            </>
          )}
        </CommandList>
      </CommandDialog>
    </div>
  );
}
