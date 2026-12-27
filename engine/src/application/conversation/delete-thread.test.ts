import { describe, expect, it } from 'vitest';
import { DomainError, startRun } from '../../domain/index.js';
import { NotFoundError } from '../errors.js';
import { buildTestApp } from '../testing/index.js';

describe('DeleteThread', () => {
  it('deletes a thread with a finished task, its messages, runs, journal and artifacts, and tells the web', async () => {
    const app = buildTestApp();
    const { thread, task } = await app.seed.task({ kind: 'research', stage: 'Done' });
    const other = await app.seed.task({ kind: 'research', stage: 'Done' });
    app.artifacts.write(task.id, 'spec.md', 'x');
    await app.uow.run(async (tx) => {
      await tx.sessions.save({
        id: 's-1',
        role: 'worker',
        threadId: thread.id,
        taskId: task.id,
        provider: 'claude',
        providerSessionId: null,
      });
      await tx.runs.save({
        ...startRun({
          id: 'r-1',
          sessionId: 's-1',
          role: 'worker',
          threadId: thread.id,
          taskId: task.id,
          at: thread.createdAt,
        }),
        status: 'completed',
      });
    });
    app.clearEffects();

    await app.deleteThread.execute(thread.id);

    await expect(app.getThread.execute(thread.id)).rejects.toBeInstanceOf(NotFoundError);
    await app.uow.run(async (tx) => {
      expect(await tx.tasks.get(task.id)).toBeNull();
      expect(await tx.messages.listByThread(thread.id)).toEqual([]);
      expect(await tx.journal.list(task.id)).toEqual([]);
      expect(await tx.runs.get('r-1')).toBeNull();
      expect(await tx.sessions.get('s-1')).toBeNull();
      // Another thread is untouched.
      expect(await tx.tasks.get(other.task.id)).not.toBeNull();
      expect((await tx.journal.list(other.task.id)).length).toBeGreaterThan(0);
    });
    expect((await app.artifacts.read(task.id, 'spec.md')).exists).toBe(false);
    expect(app.events.published).toContainEqual({ type: 'thread', id: thread.id });
  });

  it('deletes a thread that never had a task', async () => {
    const app = buildTestApp();
    const thread = await app.seed.thread();

    await app.deleteThread.execute(thread.id);

    expect((await app.getThreads.execute()).length).toBe(0);
  });

  it('answers not found for an unknown thread', async () => {
    const app = buildTestApp();

    await expect(app.deleteThread.execute('th-missing')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('refuses while a task of the thread is not finished, and keeps everything', async () => {
    const app = buildTestApp();
    const { thread, task } = await app.seed.task({ stage: 'Implementing' });

    const error = await app.deleteThread.execute(thread.id).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DomainError);
    expect((error as Error).message).toContain(task.id);
    expect(await app.getThread.execute(thread.id)).toMatchObject({ id: thread.id });
  });

  it('refuses while a run of the thread is running', async () => {
    const app = buildTestApp();
    const thread = await app.seed.thread();
    await app.uow.run(async (tx) => {
      await tx.sessions.save({
        id: 's-1',
        role: 'dispatcher',
        threadId: thread.id,
        taskId: null,
        provider: 'claude',
        providerSessionId: null,
      });
      await tx.runs.save(
        startRun({
          id: 'r-1',
          sessionId: 's-1',
          role: 'dispatcher',
          threadId: thread.id,
          taskId: null,
          at: thread.createdAt,
        }),
      );
    });

    await expect(app.deleteThread.execute(thread.id)).rejects.toBeInstanceOf(DomainError);
    expect(await app.getThread.execute(thread.id)).toMatchObject({ id: thread.id });
  });
});
