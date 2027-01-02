import { describe, expect, it } from 'vitest';
import { executorsOf, type Provider } from '../../domain/index.js';
import { ForbiddenError, InvalidInputError } from '../errors.js';
import { GetProviders } from '../queries/get-providers.js';
import { buildTestApp } from '../testing/build-test-app.js';

const registry: readonly Provider[] = [
  { name: 'claude', label: 'Claude', capabilities: ['review', 'execute'] },
  { name: 'codex', label: 'Codex', capabilities: ['review'] },
];

const input = { title: 'Export button', description: 'Add an export button' };

describe('executor provider', () => {
  it('offers only providers with an execution adapter', async () => {
    expect(executorsOf(registry).map((provider) => provider.name)).toEqual(['claude']);
    expect(await new GetProviders({ providerRegistry: registry }).execute()).toEqual({
      executors: [{ name: 'claude', label: 'Claude', isDefault: true }],
    });
  });

  it('says why an executor cannot be picked', async () => {
    const providers = new GetProviders({
      providerRegistry: registry,
      executorState: async () => ({ unavailable: 'Codex is not logged in' }),
    });

    expect((await providers.execute()).executors[0]?.unavailable).toBe('Codex is not logged in');
  });

  it('stores the choice on the thread of the message', async () => {
    const app = buildTestApp();
    const { threadId } = await app.postOwnerMessage.execute({ text: 'hi', provider: 'claude' });
    expect(app.db.tables.threads.get(threadId)?.provider).toBe('claude');
  });

  it('refuses a provider that cannot execute and stores nothing', async () => {
    const app = buildTestApp();
    await expect(
      app.postOwnerMessage.execute({ text: 'hi', provider: 'codex' }),
    ).rejects.toBeInstanceOf(InvalidInputError);
    expect(app.db.tables.threads.size).toBe(0);
    expect(app.db.tables.messages.size).toBe(0);
  });

  it('refuses a choice while the thread has an active task and stores nothing', async () => {
    const app = buildTestApp();
    const { thread } = await app.seed.task({ stage: 'Implementing' });
    const before = app.db.tables.messages.size;
    await expect(
      app.postOwnerMessage.execute({ threadId: thread.id, text: 'hi', provider: 'claude' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(app.db.tables.messages.size).toBe(before);
  });

  it.each([
    [null, 'claude'],
    ['codex' as const, 'codex'],
  ])('gives a task of a thread with choice %s the provider %s', async (choice, expected) => {
    const app = buildTestApp();
    const thread = await app.seed.thread();
    app.db.tables.threads.set(thread.id, { ...thread, provider: choice });
    const { taskId } = await app.createTask.execute(app.identity.dispatcher(thread.id), input);
    expect(app.db.tables.tasks.get(taskId)?.provider).toBe(expected);
  });

  it('records the provider on session and run, and never resumes another provider', async () => {
    const app = buildTestApp({ realRuns: true });
    const thread = await app.seed.thread();
    const { taskId } = await app.createTask.execute(app.identity.dispatcher(thread.id), input);
    const first = app.runner.forTask(taskId)!;
    expect(first.spec.maxBudgetUsd).toBeGreaterThan(0);
    await first.reportSession('s-1');
    await first.succeed();
    const sessions = () => [...app.db.tables.sessions.values()].filter((s) => s.taskId === taskId);
    expect(sessions()).toMatchObject([{ provider: 'claude', providerSessionId: 's-1' }]);
    expect([...app.db.tables.runs.values()].map((run) => run.provider)).toEqual(['claude']);

    // As if the session had been made by another provider.
    const [session] = sessions();
    app.db.tables.sessions.set(session!.id, { ...session!, provider: 'codex' });
    await app.postOwnerMessage.execute({ threadId: thread.id, text: 'continue' });

    expect(app.runner.forTask(taskId)?.spec.resumeSessionId).toBeUndefined();
    expect(sessions()).toHaveLength(2);
  });

  it('starts a codex task without claude settings and without a UI check', async () => {
    const app = buildTestApp({ realRuns: true });
    const thread = await app.seed.thread();
    app.db.tables.threads.set(thread.id, { ...thread, provider: 'codex' });
    const { taskId } = await app.createTask.execute(app.identity.dispatcher(thread.id), input);

    const { spec } = app.runner.forTask(taskId)!;

    expect(spec).toMatchObject({ provider: 'codex', model: '' });
    expect(spec.maxBudgetUsd).toBeUndefined();
    expect(spec.firstMessage).toContain('uiCheck: disabled: codex tasks are not UI-checked');
  });

  it('starts an agy task on the configured agy model, without a UI check', async () => {
    const app = buildTestApp({ realRuns: true });
    const thread = await app.seed.thread();
    app.db.tables.threads.set(thread.id, { ...thread, provider: 'agy' });
    const { taskId } = await app.createTask.execute(app.identity.dispatcher(thread.id), input);

    const { spec } = app.runner.forTask(taskId)!;

    expect(spec).toMatchObject({ provider: 'agy', model: 'gemini-4-carbon-medium' });
    expect(spec.maxBudgetUsd).toBeUndefined();
    expect(spec.firstMessage).toContain('uiCheck: disabled: agy tasks are not UI-checked');
  });
});
