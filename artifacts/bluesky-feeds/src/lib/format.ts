export function formatCompact(value: number | null | undefined): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return "0";
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (Math.abs(n) >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString();
}

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return "never";
  const normalized =
    iso.includes("T") || iso.endsWith("Z") ? iso : `${iso.replace(" ", "T")}Z`;
  const ts = new Date(normalized).getTime();
  if (!Number.isFinite(ts)) return "—";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(ts).toLocaleDateString();
}

export function atUriToBskyPostUrl(
  uri: string | null | undefined,
  authorFallback?: string | null,
): string | null {
  if (!uri || !uri.startsWith("at://")) return null;
  const parts = uri.slice(5).split("/");
  const repo = parts[0] || authorFallback;
  const collection = parts[1];
  const rkey = parts[2];
  if (!repo || !rkey) return null;
  if (collection === "app.bsky.feed.post") {
    return `https://bsky.app/profile/${repo}/post/${rkey}`;
  }
  if (collection === "app.bsky.feed.generator") {
    return `https://bsky.app/profile/${repo}/feed/${rkey}`;
  }
  if (collection === "app.bsky.graph.starterpack") {
    return `https://bsky.app/starter-pack/${repo}/${rkey}`;
  }
  if (collection === "app.bsky.graph.list") {
    return `https://bsky.app/profile/${repo}/lists/${rkey}`;
  }
  return `https://bsky.app/profile/${repo}`;
}

export function splitAlgoTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
}

/**
 * Counts grapheme clusters using Intl.Segmenter so Bluesky's 300-grapheme
 * limit matches ATProto behavior even for emojis & non-ASCII text.
 */
export function countGraphemes(text: string): number {
  if (!text) return 0;
  try {
    const IntlAny = Intl as unknown as {
      Segmenter?: new (
        locale?: string,
        opts?: { granularity: "grapheme" },
      ) => { segment: (s: string) => Iterable<unknown> };
    };
    if (IntlAny.Segmenter) {
      const seg = new IntlAny.Segmenter(undefined, { granularity: "grapheme" });
      let count = 0;
      for (const _ of seg.segment(text)) count++;
      return count;
    }
  } catch {
    // Fallback
  }
  return [...text].length;
}
