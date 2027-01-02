import { OverviewDtoSchema } from '@jarvis/shared';
import { describe, expect, it } from 'vitest';
import { buildTestApp, createTaskInNewThread } from '../testing/index.js';

const usage = (input: number, output: number) => ({
  input,
  output,
  cacheRead: 100,
  cacheWrite: 10,
});

describe('usage of a run that ends without a result line', () => {
  it('counts each assistant message once, however many lines carry it', async () => {
    const a = buildTestApp({ realRuns: true });
    const { taskId } = await createTaskInNewThread(a);
    const process = a.runner.forTask(taskId);

    await process?.reportUsage('m1', usage(5, 1));
    await process?.reportUsage('m1', usage(5, 40)); // same message, a later line: last wins
    await process?.reportUsage('m2', usage(2, 3));
    await process?.exit({ type: 'exit', code: 137, message: 'claude was killed by SIGKILL' });

    const run = [...a.db.tables.runs.values()].find((r) => r.taskId === taskId);
    expect(run).toMatchObject({
      status: 'failed',
      usage: { input: 7, output: 43, cacheRead: 200, cacheWrite: 20 },
      costUsd: 0,
    });
    // The daily total reads the run rows, so it includes these tokens.
    expect((await a.getOverview.execute()).usage.todayTokens).toBe(7 + 43 + 200 * 0.1 + 20);
  });

  it('keeps the running total on a stopped or rate-limited run, and a result line wins', async () => {
    const a = buildTestApp({ realRuns: true });
    const { taskId } = await createTaskInNewThread(a);
    const process = a.runner.forTask(taskId);
    await process?.reportUsage('m1', usage(1, 1));
    await process?.exit({ type: 'rate_limited', message: 'usage limit reached' });
    const limited = [...a.db.tables.runs.values()].find((r) => r.taskId === taskId);
    expect(limited).toMatchObject({ status: 'limit_reached', usage: { input: 1, output: 1 } });

    const b = buildTestApp({ realRuns: true });
    const other = await createTaskInNewThread(b);
    const p = b.runner.forTask(other.taskId);
    await p?.reportUsage('m1', usage(999, 999));
    await p?.succeed();
    const done = [...b.db.tables.runs.values()].find((r) => r.taskId === other.taskId);
    expect(done?.usage).toEqual({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0 });
  });
});

describe('subscription limits', () => {
  const window = (utilization: number, resetsAt: string) => ({
    utilization,
    resetsAt,
    status: 'allowed',
  });

  it('stores the latest snapshot and the overview returns it', async () => {
    const a = buildTestApp({ realRuns: true });
    const claude = async () => OverviewDtoSchema.parse(await a.getOverview.execute()).limits?.[0];
    expect((await claude())?.windows.map((w) => w.utilization)).toEqual([null, null]);
    const { taskId } = await createTaskInNewThread(a);
    const process = a.runner.forTask(taskId);

    await process?.reportSubscriptionLimits({
      fiveHour: window(0.2, '2026-12-02T02:30:00.000Z'),
      sevenDay: window(0.1, '2026-12-06T13:00:00.000Z'),
      observedAt: '2026-12-01T10:00:00.000Z',
    });
    await process?.reportSubscriptionLimits({
      fiveHour: window(0.45, '2026-12-02T02:30:00.000Z'),
      sevenDay: null, // a line for one window keeps the other
      observedAt: '2026-12-01T10:05:00.000Z',
    });

    expect(await claude()).toMatchObject({
      provider: 'claude',
      state: 'ok',
      observedAt: '2026-12-01T10:05:00.000Z',
      windows: [
        { window: 'five_hour', utilization: 0.45, resetsAt: '2026-12-02T02:30:00.000Z' },
        { window: 'seven_day', utilization: 0.1, resetsAt: '2026-12-06T13:00:00.000Z' },
      ],
    });
  });
});
