export type RankingMode =
  | "balanced"
  | "chronological"
  | "velocity"
  | "curated"
  | "gravity"
  | "discussion";

export type MediaFilter = "all" | "images" | "video" | "links" | "alt_text";

export interface RankingWeights {
  author?: number;
  velocity?: number;
  quality?: number;
  recency?: number;
  altBonus?: number;
}

export interface FeedFilterConfig {
  matchMode: "any" | "all";
  excludeKeywords: string[];
  regexPatterns: string[];
  includeDomains: string[];
  excludeDomains: string[];
  langs: string[];
  mediaOnly: MediaFilter;
  excludeReplies: boolean;
  threadsOnly: boolean;
  minChars: number;
  minWords: number;
  maxHashtags: number;
  minLikes: number;
  minAuthorScore: number;
  maxPostsPerAuthor: number;
  gravity: number;
  weights?: RankingWeights;
  pinnedPostUris: string[];
  allowedAuthors: string[];
  blockedAuthors: string[];
  sourceLists: string[];
}

export const DEFAULT_FEED_FILTER_CONFIG: FeedFilterConfig = {
  matchMode: "any",
  excludeKeywords: [],
  regexPatterns: [],
  includeDomains: [],
  excludeDomains: [],
  langs: [],
  mediaOnly: "all",
  excludeReplies: false,
  threadsOnly: false,
  minChars: 20,
  minWords: 0,
  maxHashtags: 0,
  minLikes: 0,
  minAuthorScore: 0,
  maxPostsPerAuthor: 3,
  gravity: 1.6,
  pinnedPostUris: [],
  allowedAuthors: [],
  blockedAuthors: [],
  sourceLists: [],
};

const VALID_RANKING_MODES = new Set<RankingMode>([
  "balanced",
  "chronological",
  "velocity",
  "curated",
  "gravity",
  "discussion",
]);

export function normalizeRankingMode(raw: unknown): RankingMode {
  const s = String(raw ?? "").trim() as RankingMode;
  return VALID_RANKING_MODES.has(s) ? s : "balanced";
}

/**
 * Clamp user-supplied `record.createdAt` so spoofed future/invalid timestamps (e.g. year 3002 spam)
 * cannot permanently pin posts at the top of reverse-chronological feeds.
 */
export function clampPostTimestamp(
  raw: unknown,
  fallbackIso = new Date().toISOString(),
  nowMs = Date.now(),
): string {
  if (typeof raw !== "string" || !raw.trim()) return fallbackIso;
  const parsedMs = Date.parse(raw);
  if (!Number.isFinite(parsedMs) || parsedMs > nowMs + 5 * 60_000 || parsedMs < 1_500_000_000_000) {
    return fallbackIso;
  }
  return new Date(parsedMs).toISOString();
}

function cleanStrList(arr: unknown, lower = false, limit = 100): string[] {
  if (!Array.isArray(arr)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of arr) {
    const s = lower ? String(item).toLowerCase().trim() : String(item).trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= limit) break;
  }
  return out;
}

export function parseFeedFilterConfig(raw: string | null | undefined): FeedFilterConfig {
  if (!raw || raw === "filter_config_json") return { ...DEFAULT_FEED_FILTER_CONFIG };
  try {
    const parsed = JSON.parse(raw) as Partial<FeedFilterConfig>;
    return {
      matchMode: parsed.matchMode === "all" ? "all" : "any",
      excludeKeywords: cleanStrList(parsed.excludeKeywords, true),
      regexPatterns: cleanStrList(parsed.regexPatterns, false, 10),
      includeDomains: cleanStrList(parsed.includeDomains, true, 50),
      excludeDomains: cleanStrList(parsed.excludeDomains, true, 50),
      langs: cleanStrList(parsed.langs, true, 20),
      mediaOnly: (["all", "images", "video", "links", "alt_text"].includes(String(parsed.mediaOnly))
        ? parsed.mediaOnly
        : "all") as MediaFilter,
      excludeReplies: Boolean(parsed.excludeReplies),
      threadsOnly: Boolean(parsed.threadsOnly),
      minChars:
        typeof parsed.minChars === "number" && parsed.minChars >= 0 ? parsed.minChars : 20,
      minWords:
        typeof parsed.minWords === "number" && parsed.minWords >= 0 ? parsed.minWords : 0,
      maxHashtags:
        typeof parsed.maxHashtags === "number" && parsed.maxHashtags >= 0 ? parsed.maxHashtags : 0,
      minLikes:
        typeof parsed.minLikes === "number" && parsed.minLikes >= 0 ? parsed.minLikes : 0,
      minAuthorScore:
        typeof parsed.minAuthorScore === "number" && parsed.minAuthorScore >= 0
          ? parsed.minAuthorScore
          : 0,
      maxPostsPerAuthor:
        typeof parsed.maxPostsPerAuthor === "number" && parsed.maxPostsPerAuthor >= 0
          ? parsed.maxPostsPerAuthor
          : 3,
      gravity:
        typeof parsed.gravity === "number" && parsed.gravity >= 0.5 && parsed.gravity <= 4
          ? parsed.gravity
          : 1.6,
      weights: parsed.weights && typeof parsed.weights === "object" ? parsed.weights : undefined,
      pinnedPostUris: cleanStrList(parsed.pinnedPostUris, false, 5).filter((u) =>
        u.startsWith("at://"),
      ),
      allowedAuthors: cleanStrList(parsed.allowedAuthors, false, 500),
      blockedAuthors: cleanStrList(parsed.blockedAuthors, false, 500),
      sourceLists: cleanStrList(parsed.sourceLists, false, 50),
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
  linkDomains: string;
  wordCount: number;
  hashtagCount: number;
  rootUri: string | null;
}

function tryExtractHost(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string" || !rawUrl.startsWith("http")) return null;
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

export function extractPostFeatures(
  record: Record<string, unknown> | undefined,
): ExtractedPostFeatures {
  if (!record) {
    return {
      langs: "",
      hasMedia: 0,
      hasAltText: 0,
      isReply: 0,
      linkDomains: "",
      wordCount: 0,
      hashtagCount: 0,
      rootUri: null,
    };
  }

  const rawLangs = Array.isArray(record.langs)
    ? (record.langs as unknown[]).map((l) => String(l).toLowerCase().trim()).filter(Boolean)
    : [];
  const langs = rawLangs.join(",");

  const replyObj = record.reply as { root?: { uri?: string } } | undefined;
  const isReply = replyObj ? 1 : 0;
  const rootUri = typeof replyObj?.root?.uri === "string" ? replyObj.root.uri : null;

  const textStr = typeof record.text === "string" ? record.text.trim() : "";
  const wordCount = textStr ? textStr.split(/\s+/).filter(Boolean).length : 0;
  const inlineTags = textStr.match(/(^|\s)#[\p{L}\p{N}_]+/gu);
  let hashtagCount = inlineTags ? inlineTags.length : 0;

  let hasMedia = 0;
  let hasAltText = 0;
  const domainSet = new Set<string>();

  // Extract link domains & tag counts from facets cleanly
  if (Array.isArray(record.facets)) {
    let facetTagCount = 0;
    for (const facet of record.facets as Array<{ features?: Array<Record<string, unknown>> }>) {
      for (const feat of facet.features ?? []) {
        const ft = String(feat.$type ?? "");
        if (ft.includes("tag")) facetTagCount++;
        if (ft.includes("link")) {
          const host = tryExtractHost(feat.uri);
          if (host) domainSet.add(host);
        }
      }
    }
    if (facetTagCount > hashtagCount) hashtagCount = facetTagCount;
  }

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
        const ext = e.external as { uri?: string } | undefined;
        const host = tryExtractHost(ext?.uri);
        if (host) domainSet.add(host);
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

  return {
    langs,
    hasMedia,
    hasAltText,
    isReply,
    linkDomains: [...domainSet].join(","),
    wordCount,
    hashtagCount,
    rootUri,
  };
}

export interface CompiledFeedRule {
  feedId: number;
  recordName: string;
  includeKeywords: string[];
  excludeKeywords: string[];
  compiledRegexes?: RegExp[];
  allowedAuthorsSet: Set<string>;
  blockedAuthorsSet: Set<string>;
  config: FeedFilterConfig;
}

export function compileRegexPatterns(patterns: string[]): RegExp[] {
  const out: RegExp[] = [];
  for (const p of patterns.slice(0, 10)) {
    try {
      out.push(new RegExp(p, "i"));
    } catch {
      // Ignore malformed user regexes safely
    }
  }
  return out;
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
  if (rule.config.threadsOnly && !features.rootUri && !textLower.includes("🧵")) {
    return false;
  }
  if (textTrimLen < rule.config.minChars) return false;
  if (rule.config.minWords > 0 && features.wordCount < rule.config.minWords) return false;
  if (rule.config.maxHashtags > 0 && features.hashtagCount > rule.config.maxHashtags) return false;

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

  const domains = features.linkDomains ? features.linkDomains.split(",") : [];
  if (rule.config.excludeDomains.length > 0 && domains.some((d) => rule.config.excludeDomains.includes(d))) {
    return false;
  }

  for (const ex of rule.excludeKeywords) {
    if (ex && textLower.includes(ex)) return false;
  }

  const authorAllowed =
    rule.allowedAuthorsSet.size > 0 && rule.allowedAuthorsSet.has(authorDid);

  const domainIncluded =
    rule.config.includeDomains.length > 0 &&
    domains.some((d) => rule.config.includeDomains.some((inc) => d === inc || d.endsWith(`.${inc}`)));

  // When Required Link Domains are configured, enforce them as a hard gate (allowlisted authors bypass)
  if (rule.config.includeDomains.length > 0 && !domainIncluded && !authorAllowed) {
    return false;
  }

  const regexes = rule.compiledRegexes ?? compileRegexPatterns(rule.config.regexPatterns);
  const regexMatched = regexes.length > 0 && regexes.some((rx) => rx.test(textLower));

  // Domain-only or allowlist-only feed (no keyword or regex rules specified)
  if (rule.includeKeywords.length === 0 && regexes.length === 0) {
    return authorAllowed || domainIncluded;
  }

  if (rule.config.matchMode === "all" && rule.includeKeywords.length > 0) {
    const allMatched = rule.includeKeywords.every(
      (kw) => textLower.includes(kw) || textLower.includes(`#${kw}`),
    );
    return (allMatched && (regexes.length === 0 || regexMatched)) || authorAllowed;
  }

  const anyKeyword = rule.includeKeywords.some(
    (kw) => textLower.includes(kw) || textLower.includes(`#${kw}`),
  );
  return anyKeyword || regexMatched || authorAllowed;
}
