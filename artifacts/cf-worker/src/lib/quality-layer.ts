export type QualityInput = {
  likes: number;
  reposts: number;
  replies: number;
  quotes: number;
  postAgeMinutes: number;
  text: string;
  hasMedia?: number;
  hasAltText?: number;
  hashtagCount?: number;
};

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

export function computeWeightedEngagement(input: {
  likes: number;
  reposts: number;
  replies: number;
  quotes: number;
}): number {
  return (
    Math.max(0, input.likes) +
    Math.max(0, input.reposts) * 2.2 +
    Math.max(0, input.replies) * 3.0 +
    Math.max(0, input.quotes) * 2.5
  );
}

export function computeQualityScore(input: QualityInput): number {
  const safeAge = Math.max(1, input.postAgeMinutes);
  const totalEngagement = computeWeightedEngagement(input);
  const engagementVelocity = totalEngagement / safeAge;

  // Reply depth: high reply/(likes+reposts) ratio signals real discussion
  const replyDepthProxy = input.replies / Math.max(1, input.likes + input.reposts + 1);

  // Text quality signal: reward substantive posts, penalise hashtag-stuffing & micro fragments
  const textLen = input.text.trim().length;
  const textSignal = textLen >= 100 ? 0.14 : textLen >= 45 ? 0.07 : textLen > 0 ? 0.0 : -0.05;
  const mediaSignal = input.hasMedia && input.hasMedia > 0 ? (input.hasAltText ? 0.08 : 0.03) : 0;
  const hashtagSpamPenalty =
    input.hashtagCount && input.hashtagCount > 5
      ? Math.min(0.25, (input.hashtagCount - 5) * 0.05)
      : 0;

  const velocityScore = 0.5 * Math.tanh(engagementVelocity / 4);
  const depthScore = 0.35 * Math.tanh(replyDepthProxy);

  const raw = velocityScore + depthScore + textSignal + mediaSignal + 0.05 - hashtagSpamPenalty;
  return clamp01(raw);
}

/**
 * Exponential recency decay (4h half-life by default).
 */
export function computeRecencyDecay(postAgeMinutes: number, halfLifeHours = 4): number {
  const halfLifeMinutes = Math.max(0.5, halfLifeHours) * 60;
  return Math.exp((-Math.log(2) * Math.max(0, postAgeMinutes)) / halfLifeMinutes);
}

/**
 * HackerNews-style gravity decay normalized to [0, 1] range:
 * balances viral breakthroughs against relentless time-decay gravity.
 */
export function computeGravityScore(
  weightedEngagement: number,
  postAgeHours: number,
  gravity = 1.6,
): number {
  const raw = (weightedEngagement + 1) / Math.pow(Math.max(0, postAgeHours) + 2, gravity);
  return clamp01(Math.tanh(raw / 8));
}

/**
 * Discussion score emphasizing dialogue depth (replies & quotes) over passive likes.
 */
export function computeDiscussionScore(input: {
  likes: number;
  reposts: number;
  replies: number;
  quotes: number;
}): number {
  const activeSignals = input.replies * 2.5 + input.quotes * 2.0;
  const ratio = activeSignals / Math.max(1, input.likes + input.reposts + 2);
  const volumeBoost = Math.tanh(activeSignals / 12);
  return clamp01(0.55 * volumeBoost + 0.45 * Math.tanh(ratio * 2));
}
