import { eq, sql } from 'drizzle-orm';
import type { ProviderName } from '@jarvis/shared';
import type { ProviderLimitsRepository } from '../../application/ports/provider-limits-repository.js';
import type { SubscriptionLimits, SubscriptionWindow } from '../../domain/index.js';
import type { Executor } from './client.js';
import { providerLimits } from './schema.js';
import { toDate, toIso } from './time.js';

/** The group of the windows a run reports; a provider with several quotas adds its own groups. */
const GROUP = 'subscription';
const SOURCE = 'run';
const WINDOWS = { fiveHour: 'five_hour', sevenDay: 'seven_day' } as const;

type Row = typeof providerLimits.$inferSelect;

const toWindow = (row: Row | undefined): SubscriptionWindow | null =>
  row === undefined
    ? null
    : {
        // Stored in percent; rounding drops the noise of the multiplication.
        utilization: Number((row.usedPercent / 100).toFixed(10)),
        resetsAt: toIso(row.resetsAt),
        status: row.status,
      };

export class PgProviderLimitsRepository implements ProviderLimitsRepository {
  constructor(private readonly db: Executor) {}

  async save(provider: ProviderName, next: SubscriptionLimits): Promise<void> {
    const observedAt = toDate(next.observedAt);
    for (const key of ['fiveHour', 'sevenDay'] as const) {
      const window = next[key];
      if (window === null) continue;
      const values = {
        usedPercent: window.utilization * 100,
        resetsAt: toDate(window.resetsAt),
        status: window.status,
        source: SOURCE,
        observedAt,
      };
      await this.db
        .insert(providerLimits)
        .values({ provider, group: GROUP, window: WINDOWS[key], ...values })
        .onConflictDoUpdate({
          target: [providerLimits.provider, providerLimits.group, providerLimits.window],
          set: values,
        });
    }
  }

  async get(provider: ProviderName): Promise<SubscriptionLimits | null> {
    const rows = await this.db
      .select()
      .from(providerLimits)
      .where(sql`${eq(providerLimits.provider, provider)} and ${eq(providerLimits.group, GROUP)}`);
    if (rows.length === 0) return null;
    const newest = Math.max(...rows.map((row) => row.observedAt.getTime()));
    return {
      fiveHour: toWindow(rows.find((row) => row.window === WINDOWS.fiveHour)),
      sevenDay: toWindow(rows.find((row) => row.window === WINDOWS.sevenDay)),
      observedAt: toIso(new Date(newest)),
    };
  }
}
