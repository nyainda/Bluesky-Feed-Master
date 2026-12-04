import { useQueryClient } from "@tanstack/react-query";
import {
  useGetBlueskyProfile,
  useGetFollowerGrowth,
  useSnapshotFollowers,
} from "@workspace/api-client-react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { toast } from "sonner";
import { Camera, Loader2, TrendingUp, UserCheck, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatCompact } from "@/lib/format";

export default function OverviewGrowthTab() {
  const queryClient = useQueryClient();
  const { data: profile } = useGetBlueskyProfile();
  const { data: snapshots = [] } = useGetFollowerGrowth();
  const snapshotMut = useSnapshotFollowers({
    mutation: {
      onSuccess: () => {
        toast.success("Follower snapshot recorded");
        queryClient.invalidateQueries({ queryKey: ["/api/bluesky/follower-growth"] });
      },
      onError: () => toast.error("Failed to record snapshot"),
    },
  });

  const ordered = snapshots.slice().reverse();
  const latest = ordered[ordered.length - 1];
  const prev = ordered[ordered.length - 2];
  const followerDelta = latest && prev ? latest.followersCount - prev.followersCount : 0;

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground">Followers</CardTitle>
            <Users className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="font-display text-2xl font-bold tabular-nums">
              {formatCompact(profile?.followersCount ?? latest?.followersCount ?? 0)}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {followerDelta >= 0 ? `+${followerDelta}` : followerDelta} since previous snapshot
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground">Following</CardTitle>
            <UserCheck className="h-4 w-4 text-sky-500" />
          </CardHeader>
          <CardContent>
            <div className="font-display text-2xl font-bold tabular-nums">
              {formatCompact(profile?.followsCount ?? latest?.followsCount ?? 0)}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Ratio:{" "}
              {profile && profile.followsCount > 0
                ? (profile.followersCount / profile.followsCount).toFixed(2)
                : "—"}
              x follower/following
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground">Account Posts</CardTitle>
            <TrendingUp className="h-4 w-4 text-emerald-500" />
          </CardHeader>
          <CardContent className="flex items-end justify-between">
            <div>
              <div className="font-display text-2xl font-bold tabular-nums">
                {formatCompact(profile?.postsCount ?? latest?.postsCount ?? 0)}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">{ordered.length} historical snapshots</p>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => snapshotMut.mutate()}
              disabled={snapshotMut.isPending}
              className="gap-1"
            >
              {snapshotMut.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Camera className="h-3.5 w-3.5" />
              )}
              Snapshot
            </Button>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Follower Trajectory</CardTitle>
          <CardDescription>Followers vs following recorded across up to 90 snapshots</CardDescription>
        </CardHeader>
        <CardContent className="h-72">
          {ordered.length === 0 ? (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
              Click “Snapshot” above to capture your first growth datapoint.
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={ordered} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
                <XAxis
                  dataKey="recordedAt"
                  tick={{ fontSize: 11 }}
                  tickFormatter={(v) => String(v).slice(5, 10)}
                />
                <YAxis tick={{ fontSize: 11 }} tickFormatter={(v) => formatCompact(Number(v))} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "hsl(var(--card))",
                    borderColor: "hsl(var(--border))",
                    borderRadius: "8px",
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="followersCount"
                  name="Followers"
                  stroke="hsl(var(--primary))"
                  fill="hsl(var(--primary) / 0.2)"
                />
                <Area
                  type="monotone"
                  dataKey="followsCount"
                  name="Following"
                  stroke="#94a3b8"
                  fill="transparent"
                  strokeDasharray="4 4"
                />
              </AreaChart>
            </ResponsiveContainer>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
