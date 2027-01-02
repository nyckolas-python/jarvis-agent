import type { IsoTime } from './time.js';

/** One window of the Claude subscription as the CLI reports it. */
export interface SubscriptionWindow {
  /** 0..1 of the allowance used. */
  readonly utilization: number;
  readonly resetsAt: IsoTime;
  readonly status: string;
}

/** Models that share one quota. Claude and codex have one; agy has two. */
export type LimitGroup = 'subscription' | 'gemini' | 'claude_gpt';

export const quotaGroup = (provider: string, model: string): LimitGroup => {
  if (provider !== 'agy') return 'subscription';
  return /claude|gpt/i.test(model) ? 'claude_gpt' : 'gemini';
};

/** What the CLI last said about one quota of a subscription. */
export interface SubscriptionLimits {
  readonly fiveHour: SubscriptionWindow | null;
  readonly sevenDay: SubscriptionWindow | null;
  /** Only codex has a window of this length. */
  readonly thirtyDay?: SubscriptionWindow | null;
  readonly observedAt: IsoTime;
  /** `subscription` when left out. */
  readonly group?: LimitGroup;
}

/** A line that reports one window must not erase the other: keep the earlier window where `next` has none. */
export function mergeSubscriptionLimits(
  previous: SubscriptionLimits | null,
  next: SubscriptionLimits,
): SubscriptionLimits {
  const thirtyDay = next.thirtyDay ?? previous?.thirtyDay;
  return {
    fiveHour: next.fiveHour ?? previous?.fiveHour ?? null,
    // A long window that moved to 30 days must not leave its old weekly copy behind.
    sevenDay: next.sevenDay ?? (next.thirtyDay ? null : (previous?.sevenDay ?? null)),
    ...(thirtyDay === undefined ? {} : { thirtyDay }),
    observedAt: next.observedAt,
    ...(next.group === undefined ? {} : { group: next.group }),
  };
}
