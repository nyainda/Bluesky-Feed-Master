export type RankingMode = "balanced" | "chronological" | "velocity" | "curated";

export type MediaFilter = "all" | "images" | "video" | "links" | "alt_text";

export interface FeedFilterConfig {
  matchMode: "any" | "all";
  excludeKeywords: string[];
  langs: string[];
  mediaOnly: MediaFilter;
  excludeReplies: boolean;
  minChars: number;
  minLikes: number;
  minAuthorScore: number;
  allowedAuthors: string[];
  blockedAuthors: string[];
  sourceLists: string[];
}

export const DEFAULT_FEED_FILTER_CONFIG: FeedFilterConfig = {
  matchMode: "any",
  excludeKeywords: [],
  langs: [],
  mediaOnly: "all",
  excludeReplies: false,
  minChars: 20,
  minLikes: 0,
  minAuthorScore: 0,
  allowedAuthors: [],
  blockedAuthors: [],
  sourceLists: [],
};

export function parseFeedFilterConfig(raw: string | null | undefined): FeedFilterConfig {
  if (!raw) return { ...DEFAULT_FEED_FILTER_CONFIG };
  try {
    const parsed = JSON.parse(raw) as Partial<FeedFilterConfig>;
    return {
      matchMode: parsed.matchMode === "all" ? "all" : "any",
      excludeKeywords: Array.isArray(parsed.excludeKeywords)
        ? parsed.excludeKeywords.map((s) => String(s).toLowerCase().trim()).filter(Boolean)
        : [],
      langs: Array.isArray(parsed.langs)
        ? parsed.langs.map((s) => String(s).toLowerCase().trim()).filter(Boolean)
        : [],
      mediaOnly: (["all", "images", "video", "links", "alt_text"].includes(String(parsed.mediaOnly))
        ? parsed.mediaOnly
        : "all") as MediaFilter,
      excludeReplies: Boolean(parsed.excludeReplies),
      minChars: typeof parsed.minChars === "number" && parsed.minChars >= 0 ? parsed.minChars : 20,
      minLikes: typeof parsed.minLikes === "number" && parsed.minLikes >= 0 ? parsed.minLikes : 0,
      minAuthorScore:
        typeof parsed.minAuthorScore === "number" && parsed.minAuthorScore >= 0
          ? parsed.minAuthorScore
          : 0,
      allowedAuthors: Array.isArray(parsed.allowedAuthors)
        ? parsed.allowedAuthors.map((s) => String(s).trim()).filter(Boolean)
        : [],
      blockedAuthors: Array.isArray(parsed.blockedAuthors)
        ? parsed.blockedAuthors.map((s) => String(s).trim()).filter(Boolean)
        : [],
      sourceLists: Array.isArray(parsed.sourceLists)
        ? parsed.sourceLists.map((s) => String(s).trim()).filter(Boolean)
        : [],
    };
  } catch {
    return { ...DEFAULT_FEED_FILTER_CONFIG };
  }
}

export const MEDIA_FLAG_IMAGES = 1;
export const MEDIA_FLAG_VIDEO = 2;
export const MEDIA_FLAG_LINK = 4;
export const MEDIA_FLAG_QUOTE = 8;

export interface ExtractedPostFeatures {
  langs: string;
  hasMedia: number;
  hasAltText: number;
  isReply: number;
}

export function extractPostFeatures(record: Record<string, unknown> | undefined): ExtractedPostFeatures {
  if (!record) return { langs: "", hasMedia: 0, hasAltText: 0, isReply: 0 };

  const rawLangs = Array.isArray(record.langs)
    ? (record.langs as unknown[]).map((l) => String(l).toLowerCase().trim()).filter(Boolean)
    : [];
  const langs = rawLangs.join(",");

  const isReply = record.reply ? 1 : 0;

  let hasMedia = 0;
  let hasAltText = 0;

  const embed = record.embed as Record<string, unknown> | undefined;
  if (embed && typeof embed === "object") {
    const inspectEmbed = (e: Record<string, unknown>) => {
      const t = String(e.$type ?? "");
      if (t.includes("images") || Array.isArray(e.images)) {
        hasMedia |= MEDIA_FLAG_IMAGES;
        const imgs = Array.isArray(e.images) ? (e.images as Array<{ alt?: string }>) : [];
        if (imgs.some((img) => typeof img.alt === "string" && img.alt.trim().length > 0)) {
          hasAltText = 1;
        }
      }
      if (t.includes("video") || e.video) {
        hasMedia |= MEDIA_FLAG_VIDEO;
        if (typeof e.alt === "string" && e.alt.trim().length > 0) hasAltText = 1;
      }
      if (t.includes("external") || e.external) {
        hasMedia |= MEDIA_FLAG_LINK;
      }
      if (t.includes("record")) {
        hasMedia |= MEDIA_FLAG_QUOTE;
      }
    };

    inspectEmbed(embed);
    if (embed.media && typeof embed.media === "object") {
      inspectEmbed(embed.media as Record<string, unknown>);
    }
  }

  return { langs, hasMedia, hasAltText, isReply };
}

export interface CompiledFeedRule {
  feedId: number;
  recordName: string;
  includeKeywords: string[];
  excludeKeywords: string[];
  allowedAuthorsSet: Set<string>;
  blockedAuthorsSet: Set<string>;
  config: FeedFilterConfig;
}

export function evaluateFeedMatch(
  textLower: string,
  textTrimLen: number,
  authorDid: string,
  features: ExtractedPostFeatures,
  rule: CompiledFeedRule,
): boolean {
  if (rule.blockedAuthorsSet.has(authorDid)) return false;
  if (rule.config.excludeReplies && features.isReply === 1) return false;
  if (textTrimLen < rule.config.minChars) return false;

  if (rule.config.langs.length > 0) {
    const postLangs = features.langs ? features.langs.split(",") : [];
    if (!postLangs.some((l) => rule.config.langs.includes(l))) return false;
  }

  switch (rule.config.mediaOnly) {
    case "images":
      if ((features.hasMedia & MEDIA_FLAG_IMAGES) === 0) return false;
      break;
    case "video":
      if ((features.hasMedia & MEDIA_FLAG_VIDEO) === 0) return false;
      break;
    case "links":
      if ((features.hasMedia & MEDIA_FLAG_LINK) === 0) return false;
      break;
    case "alt_text":
      if (features.hasAltText === 0) return false;
      break;
  }

  for (const ex of rule.excludeKeywords) {
    if (ex && textLower.includes(ex)) return false;
  }

  // Allowlist author match (curated / list-backed feed)
  const authorAllowed =
    rule.allowedAuthorsSet.size > 0 && rule.allowedAuthorsSet.has(authorDid);

  if (rule.includeKeywords.length === 0) {
    return authorAllowed;
  }

  if (rule.config.matchMode === "all") {
    const allMatched = rule.includeKeywords.every(
      (kw) => textLower.includes(kw) || textLower.includes(`#${kw}`),
    );
    return allMatched || authorAllowed;
  }

  const anyMatched = rule.includeKeywords.some(
    (kw) => textLower.includes(kw) || textLower.includes(`#${kw}`),
  );
  return anyMatched || authorAllowed;
}
