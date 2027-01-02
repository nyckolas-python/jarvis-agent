import { describe, expect, it, vi } from 'vitest';
import { buildTestApp } from '../testing/index.js';
import { SequentialIds } from '../testing/fakes.js';
import type { Outbox } from '../transaction.js';
import { ThreadMessages } from './thread-messages.js';

/**
 * Both writers store the whole thread row. An unlocked read can be older than a concurrent executor
 * choice, so here `get` answers with the row from before the choice and only `lock` sees it.
 */
const withStaleReads = async () => {
  const app = buildTestApp();
  const { thread } = await app.seed.task({ stage: 'Implementing' });
  const threads = app.uow.repositories.threads;
  const before = await threads.get(thread.id);
  await threads.save({ ...before!, provider: 'codex' });
  const lock = vi.fn(async (id: string) => app.db.tables.threads.get(id) ?? null);
  threads.lock = lock;
  threads.get = async () => before;
  return { app, thread };
};

describe('concurrent thread writes keep the chosen executor', () => {
  it('when a message is posted', async () => {
    const { app, thread } = await withStaleReads();

    const messages = new ThreadMessages({ ids: new SequentialIds(), clock: app.clock });
    const outbox = { messageCreated: () => {} } as unknown as Outbox;
    await app.uow.run((tx) =>
      messages.postOwner(tx, outbox, { threadId: thread.id, taskId: null, text: 'hello' }),
    );

    expect(app.db.tables.threads.get(thread.id)?.provider).toBe('codex');
  });

  it('when the thread is archived', async () => {
    const { app, thread } = await withStaleReads();

    await app.archiveThread.execute({ threadId: thread.id, archived: true });

    expect(app.db.tables.threads.get(thread.id)?.provider).toBe('codex');
  });
});
