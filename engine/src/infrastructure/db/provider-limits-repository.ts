import { and, eq } from 'drizzle-orm';
import type { ProviderName } from '@jarvis/shared';
import type { ProviderLimitsRepository } from '../../application/ports/provider-limits-repository.js';
import type { LimitGroup, SubscriptionLimits, SubscriptionWindow } from '../../domain/index.js';
import type { Executor } from './client.js';
import { providerLimits } from './schema.js';
import { toDate, toIso } from './time.js';

const SOURCE = 'run';
const WINDOWS = { fiveHour: 'five_hour', sevenDay: 'seven_day', thirtyDay: 'thirty_day' } as const;

type Row = typeof providerLimits.$inferSelect;

const toWindow = (row: Row | undefined, newest: number): SubscriptionWindow | null =>
  row === undefined
    ? null
    : {
        // Stored in percent; rounding drops the noise of the multiplication.
        utilization: Number((row.usedPercent / 100).toFixed(10)),
        resetsAt: toIso(row.resetsAt),
        status: row.status,
        ...(row.observedAt.getTime() === newest ? {} : { observedAt: toIso(row.observedAt) }),
      };

export class PgProviderLimitsRepository implements ProviderLimitsRepository {
  constructor(private readonly db: Executor) {}

  async save(provider: ProviderName, next: SubscriptionLimits): Promise<void> {
    const observedAt = toDate(next.observedAt);
    const group = next.group ?? 'subscription';
    if (next.thirtyDay && next.sevenDay === null) {
      await this.db
        .delete(providerLimits)
        .where(and(this.of(provider, group), eq(providerLimits.window, WINDOWS.sevenDay)));
    }
    for (const key of ['fiveHour', 'sevenDay', 'thirtyDay'] as const) {
      const window = next[key];
      if (window == null) continue;
      const values = {
        usedPercent: window.utilization * 100,
        resetsAt: toDate(window.resetsAt),
        status: window.status,
        source: SOURCE,
        observedAt: window.observedAt === undefined ? observedAt : toDate(window.observedAt),
      };
      await this.db
        .insert(providerLimits)
        .values({ provider, group, window: WINDOWS[key], ...values })
        .onConflictDoUpdate({
          target: [providerLimits.provider, providerLimits.group, providerLimits.window],
          set: values,
        });
    }
  }

  private of(provider: ProviderName, group: LimitGroup) {
    return and(eq(providerLimits.provider, provider), eq(providerLimits.group, group));
  }

  async get(
    provider: ProviderName,
    group: LimitGroup = 'subscription',
  ): Promise<SubscriptionLimits | null> {
    const rows = await this.db.select().from(providerLimits).where(this.of(provider, group));
    if (rows.length === 0) return null;
    const newest = Math.max(...rows.map((row) => row.observedAt.getTime()));
    return {
      fiveHour: toWindow(
        rows.find((row) => row.window === WINDOWS.fiveHour),
        newest,
      ),
      sevenDay: toWindow(
        rows.find((row) => row.window === WINDOWS.sevenDay),
        newest,
      ),
      ...(rows.some((row) => row.window === WINDOWS.thirtyDay)
        ? {
            thirtyDay: toWindow(
              rows.find((row) => row.window === WINDOWS.thirtyDay),
              newest,
            ),
          }
        : {}),
      observedAt: toIso(new Date(newest)),
      ...(group === 'subscription' ? {} : { group }),
    };
  }
}
