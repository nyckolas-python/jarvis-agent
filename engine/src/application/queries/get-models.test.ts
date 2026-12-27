import { describe, expect, it } from 'vitest';
import { buildTestApp } from '../testing/index.js';

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0 };

async function runWith(
  app: ReturnType<typeof buildTestApp>,
  id: string,
  startedAt: string,
  models: string[],
) {
  const { task } = await app.seed.task({ stage: 'Context' });
  await app.uow.run((tx) =>
    tx.runs.save({
      id,
      sessionId: `s-${id}`,
      role: 'worker',
      threadId: task.threadId,
      taskId: task.id,
      provider: 'claude',
      status: 'completed',
      startedAt,
      finishedAt: startedAt,
      costUsd: 0,
      turns: 1,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      stopReason: 'success',
      modelUsage: Object.fromEntries(models.map((m) => [m, usage])),
      exitCode: 0,
      error: null,
    }),
  );
}

describe('GetModels', () => {
  it('labels every alias with its capitalised name before any run', async () => {
    const app = buildTestApp();

    const models = await app.getModels.execute();

    expect(models).toEqual([
      { alias: 'fable', resolvedId: null, label: 'Fable' },
      { alias: 'opus', resolvedId: null, label: 'Opus' },
      { alias: 'sonnet', resolvedId: null, label: 'Sonnet' },
      { alias: 'haiku', resolvedId: null, label: 'Haiku' },
    ]);
  });

  it('uses the id the latest run recorded for each alias', async () => {
    const app = buildTestApp();
    await runWith(app, 'r1', '2026-01-01T00:00:00.000Z', ['claude-opus-5-4']);
    await runWith(app, 'r2', '2026-02-01T00:00:00.000Z', ['claude-opus-5-5', 'claude-haiku-5-5']);

    const models = await app.getModels.execute();

    expect(Object.fromEntries(models.map((m) => [m.alias, [m.resolvedId, m.label]]))).toEqual({
      fable: [null, 'Fable'],
      opus: ['claude-opus-5-5', 'Opus 5.5'],
      sonnet: [null, 'Sonnet'],
      haiku: ['claude-haiku-5-5', 'Haiku 5.5'],
    });
  });
});
