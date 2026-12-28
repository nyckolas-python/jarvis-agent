import { describe, expect, it } from 'vitest';
import { buildTestApp } from '../testing/build-test-app.js';

const TEXT = { title: 'Add rules', body: '## What\nRules.' };
const change = (content: string) => [{ path: 'AGENTS.md', content }];

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function setup() {
  const app = buildTestApp();
  const seeded = await app.seed.task({ stage: 'Implementing' });
  return { app, ...seeded, worker: app.identity.worker(seeded.task) };
}

async function card(app: ReturnType<typeof buildTestApp>, after = 0): Promise<string> {
  for (let i = 0; i < 100; i += 1) {
    const cards = [...app.db.tables.messages.values()].filter((m) => m.kind === 'permission');
    const body = cards[after]?.body as { permissionId: string } | undefined;
    if (body !== undefined) return body.permissionId;
    await tick();
  }
  throw new Error('no permission card');
}

describe('OpenPr — instruction files', () => {
  it('pushes nothing when the owner denies', async () => {
    const { app, worker } = await setup();
    app.branchPublisher.instructions = change('100644:aaa');

    const running = app.openPr.execute(worker, TEXT);
    await app.answerPermission.execute(await card(app), 'deny');

    expect(await running).toMatchObject({ ok: false, reason: 'instructions_declined' });
    expect(app.branchPublisher.pushes).toEqual([]);
    expect(app.codeHost.pullRequests).toEqual([]);
  });

  it('allows exactly the shown content and asks again for a new one', async () => {
    const { app, worker } = await setup();
    app.branchPublisher.instructions = change('100644:aaa');

    const first = app.openPr.execute(worker, TEXT);
    await app.answerPermission.execute(await card(app), 'allow');
    expect(await first).toMatchObject({ ok: true });

    expect(await app.openPr.execute(worker, {})).toMatchObject({ ok: true });

    app.branchPublisher.instructions = change('100644:bbb');
    const changed = app.openPr.execute(worker, {});
    await app.answerPermission.execute(await card(app, 1), 'deny');
    expect(await changed).toMatchObject({ ok: false, reason: 'instructions_declined' });
  });

  it('pushes nothing when the base cannot be fetched', async () => {
    const { app, worker } = await setup();
    app.branchPublisher.instructions = null;

    const result = await app.openPr.execute(worker, TEXT);

    expect(result).toMatchObject({ ok: false, reason: 'host_error' });
    expect(app.branchPublisher.pushes).toEqual([]);
  });
});
