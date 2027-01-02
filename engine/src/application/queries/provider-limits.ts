import type { LimitWindowDto, ProviderLimitsDto } from '@jarvis/shared';
import { toMs, type SubscriptionLimits } from '../../domain/index.js';
import type { Clock } from '../ports/clock.js';

export type PolledProvider = 'codex' | 'agy';

/** A provider whose limits can be asked for without running a model. */
export interface LimitsSource {
  /** Why the provider cannot be used; null when it can. */
  unavailable(): Promise<string | null>;
  /** Reads the limits and stores them. Never renews or rewrites a login. Throws when it cannot. */
  refresh(): Promise<void>;
}

export interface LimitsPollState {
  readonly state: ProviderLimitsDto['state'];
  readonly reason: string | null;
}

const REFRESH_MS = 5 * 60_000;
const OK: LimitsPollState = { state: 'ok', reason: null };
export const POLL_FAILED = 'The last read of the limits failed';

/** Refreshes the limits in the background when someone looks at them and they are old. */
export class LimitsPoller {
  private readonly attempted = new Map<PolledProvider, number>();
  private readonly failed = new Map<PolledProvider, number>();
  private readonly running = new Map<PolledProvider, Promise<void>>();

  constructor(
    private readonly deps: {
      readonly sources: Readonly<Record<PolledProvider, LimitsSource>>;
      readonly clock: Clock;
      /** Tells the UI to read the overview again. */
      readonly changed: () => void;
    },
  ) {}

  async check(provider: PolledProvider, observedAt: string | null): Promise<LimitsPollState> {
    const source = this.deps.sources[provider];
    const reason = await source.unavailable().catch(() => 'Its availability cannot be checked');
    if (reason !== null) return { state: 'unavailable', reason };
    const now = toMs(this.deps.clock.now());
    const seen = observedAt === null ? 0 : toMs(observedAt);
    const failedAt = this.failed.get(provider);
    // A run may have reported the limits after the failed read.
    const failing = failedAt !== undefined && failedAt >= seen;
    const stale = failing || now - seen >= REFRESH_MS;
    const due = now - (this.attempted.get(provider) ?? 0) >= REFRESH_MS;
    if (stale && due && !this.running.has(provider)) this.start(provider, now);
    return failing ? { state: 'failed', reason: POLL_FAILED } : OK;
  }

  /** Resolves when the reads in progress are done. */
  async settled(): Promise<void> {
    await Promise.all(this.running.values());
  }

  private start(provider: PolledProvider, now: number): void {
    this.attempted.set(provider, now);
    const read = this.deps.sources[provider]
      .refresh()
      .then(
        () => void this.failed.delete(provider),
        () => void this.failed.set(provider, now),
      )
      .then(() => {
        this.running.delete(provider);
        this.deps.changed();
      });
    this.running.set(provider, read);
  }
}

const KEYS = { five_hour: 'fiveHour', seven_day: 'sevenDay', thirty_day: 'thirtyDay' } as const;
type WindowName = keyof typeof KEYS;

/** The quotas shown, each with the windows it is known to have. */
export const QUOTAS = [
  { provider: 'claude', group: 'subscription', windows: ['five_hour', 'seven_day'] },
  { provider: 'codex', group: 'subscription', windows: ['thirty_day'] },
  { provider: 'agy', group: 'gemini', windows: ['five_hour', 'seven_day'] },
  { provider: 'agy', group: 'claude_gpt', windows: ['five_hour', 'seven_day'] },
] as const;

export function limitsDto(
  quota: (typeof QUOTAS)[number],
  stored: SubscriptionLimits | null,
  poll: LimitsPollState,
): ProviderLimitsDto {
  const expected: readonly WindowName[] = quota.windows;
  const windows = (Object.keys(KEYS) as WindowName[]).flatMap((name): LimitWindowDto[] => {
    const window = stored?.[KEYS[name]] ?? null;
    // Codex plans differ: once it has reported, show exactly the windows it named.
    const assumed = expected.includes(name) && (quota.provider !== 'codex' || stored === null);
    if (window === null && !assumed) return [];
    return [
      {
        window: name,
        utilization: window?.utilization ?? null,
        resetsAt: window?.resetsAt ?? null,
      },
    ];
  });
  return {
    provider: quota.provider,
    group: quota.group,
    ...poll,
    observedAt: stored?.observedAt ?? null,
    windows,
  };
}
