import { JarvisConfigSchema } from '@jarvis/shared';
import type { TaskStage } from '@jarvis/shared';
import { describe, expect, it, vi } from 'vitest';
import { NonRetryableStartError } from '../errors.js';
import {
  buildTestApp,
  createTaskInNewThread,
  systemTexts,
  type TestApp,
  type TestAppOptions,
} from '../testing/index.js';

function configWith(limits: Record<string, number>) {
  return JarvisConfigSchema.parse({
    repo: { path: '/jarvis/repo' },
    limits: { autoContinueRuns: 0, ...limits },
  });
}

const app = (options: TestAppOptions = {}): TestApp => buildTestApp({ ...options, realRuns: true });

describe('RunScheduler worker slots (DSP-08, LIM-05)', () => {
  it('queues the second task with a position message and starts it when the first exits', async () => {
    const a = app();
    const first = await createTaskInNewThread(a);
    const second = await createTaskInNewThread(a);

    expect(a.runner.processes.map((p) => p.spec.taskId)).toEqual([first.taskId]);
    expect(await a.scheduler.isQueued(second.taskId)).toBe(true);
    expect(systemTexts(a, second.thread.id)).toEqual([
      `Queued — position 1 in the queue, waiting for a free worker slot (in use: ${first.taskId}, Context)`,
    ]);
    expect(a.task(second.taskId).stage).toBe('Intake');

    await a.runner.forTask(first.taskId)?.succeed();

    expect(a.runner.processes.map((p) => p.spec.taskId)).toEqual([first.taskId, second.taskId]);
    expect(await a.scheduler.isQueued(second.taskId)).toBe(false);
    expect(a.task(second.taskId).stage).toBe('Context');
  });

  it('numbers the queue and serves it first in, first out', async () => {
    const a = app();
    const first = await createTaskInNewThread(a);
    const second = await createTaskInNewThread(a);
    const third = await createTaskInNewThread(a);

    expect(systemTexts(a, third.thread.id)).toEqual([
      expect.stringMatching(/^Queued — position 2 in the queue/),
    ]);
    await a.runner.forTask(first.taskId)?.succeed();
    expect(a.runner.live.map((p) => p.spec.taskId)).toEqual([second.taskId]);
  });

  it('reads the slot limit when it decides, so a raised limit applies without a restart', async () => {
    const a = app();
    await createTaskInNewThread(a);
    const second = await createTaskInNewThread(a);
    expect(a.runner.live).toHaveLength(1);

    a.config.set(configWith({ maxConcurrentWorkers: 2 }));
    await a.scheduler.resumeQueued();

    expect(a.runner.live.map((p) => p.spec.taskId)).toContain(second.taskId);
  });

  it('never starts two processes for the same request', async () => {
    const a = app();
    const { taskId } = await createTaskInNewThread(a);
    const second = await createTaskInNewThread(a);

    await Promise.all([
      a.scheduler.requestWorkerRun(taskId),
      a.scheduler.requestWorkerRun(taskId),
      a.scheduler.requestWorkerRun(second.taskId),
      a.scheduler.requestWorkerRun(second.taskId),
    ]);

    expect(a.runner.processes).toHaveLength(1);
    expect(systemTexts(a, second.thread.id)).toEqual([
      expect.stringMatching(/^Queued — position 1 in the queue/),
    ]);
  });

  it('answers an owner message to a queued task at once, saying why it waits', async () => {
    const a = app();
    const first = await createTaskInNewThread(a);
    const second = await createTaskInNewThread(a);

    await a.postOwnerMessage.execute({ threadId: second.thread.id, text: 'wait for me' });

    expect(systemTexts(a, second.thread.id).at(-1)).toBe(
      `Your message waits for the worker of ${second.taskId}: position 1 in the queue, waiting for a free worker slot (in use: ${first.taskId}, Context). "Send now" hands it to the dispatcher instead.`,
    );
  });

  it('skips a held task in the queue and starts it once resumed', async () => {
    const a = app();
    const first = await createTaskInNewThread(a);
    const second = await createTaskInNewThread(a);
    const third = await createTaskInNewThread(a);
    await a.holdTask.execute({ taskId: second.taskId });

    await a.runner.forTask(first.taskId)?.succeed();
    expect(a.runner.live.map((p) => p.spec.taskId)).toEqual([third.taskId]);
    expect(await a.scheduler.isQueued(second.taskId)).toBe(true);

    await a.runner.forTask(third.taskId)?.succeed();
    expect(a.runner.live).toEqual([]);

    await a.resumeTask.execute({ taskId: second.taskId });
    expect(a.runner.live.map((p) => p.spec.taskId)).toEqual([second.taskId]);
  });

  it('says a held task waits for the owner when a message reaches it', async () => {
    const a = app();
    await createTaskInNewThread(a);
    const second = await createTaskInNewThread(a);
    await a.holdTask.execute({ taskId: second.taskId });

    await a.postOwnerMessage.execute({ threadId: second.thread.id, text: 'and also this' });

    expect(systemTexts(a, second.thread.id).at(-1)).toBe(
      `Your message waits for the worker of ${second.taskId}: on hold until you resume it. "Send now" hands it to the dispatcher instead.`,
    );
  });

  it("runs a task's worker on the model the owner chose", async () => {
    const a = app();
    const first = await createTaskInNewThread(a);
    const second = await createTaskInNewThread(a);
    await a.setTaskModel.execute({ taskId: second.taskId, model: 'fable' });

    await a.runner.forTask(first.taskId)?.succeed();

    expect(a.runner.forTask(first.taskId)?.spec.model).not.toBe('fable');
    expect(a.runner.forTask(second.taskId)?.spec.model).toBe('fable');
  });

  it('drops queued work of a cancelled task', async () => {
    const a = app();
    const first = await createTaskInNewThread(a);
    const second = await createTaskInNewThread(a);

    await a.cancelTask.execute({ taskId: second.taskId });
    await a.runner.forTask(first.taskId)?.succeed();

    expect(await a.scheduler.isQueued(second.taskId)).toBe(false);
    expect(a.runner.processes.map((p) => p.spec.taskId)).toEqual([first.taskId]);
  });

  it('stops the live worker of a cancelled task', async () => {
    const a = app();
    const { taskId } = await createTaskInNewThread(a);

    await a.cancelTask.execute({ taskId });

    expect(a.runner.forTask(taskId)?.stopped).toBe(true);
    expect([...a.db.tables.runs.values()].map((r) => r.status)).toEqual(['stopped']);
  });

  it('does not start a worker for a task that waits for the owner', async () => {
    const a = app();
    const { task } = await a.seed.task({ stage: 'Spec Review' });

    await a.scheduler.requestWorkerRun(task.id);

    expect(a.runner.processes).toHaveLength(0);
    expect(await a.scheduler.isQueued(task.id)).toBe(false);
  });

  it('reports a runner that cannot start as a failed run and a message', async () => {
    const a = app();
    a.runner.failNext(new Error('spawn claude ENOENT'));

    const { thread } = await createTaskInNewThread(a);

    const runs = [...a.db.tables.runs.values()];
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'failed' });
    expect(runs[0]?.error).toContain('spawn claude ENOENT');
    expect(await a.scheduler.isQueued('T-1')).toBe(false);
    expect(systemTexts(a, thread.id)).toEqual([
      'The worker run of T-1 failed: could not start claude: spawn claude ENOENT',
    ]);
  });
});

describe('RunScheduler daily budget (LIM-04)', () => {
  it('starts nothing once the budget is used up, tells the thread once, and resumes when it is raised', async () => {
    const a = app();
    a.config.set(configWith({ dailyBudgetTokens: 10 }));
    const first = await createTaskInNewThread(a);
    await a.runner.forTask(first.taskId)?.succeed(1.5);

    const second = await createTaskInNewThread(a);
    await a.scheduler.requestWorkerRun(second.taskId);

    expect(a.runner.processes).toHaveLength(1);
    expect(systemTexts(a, second.thread.id)).toHaveLength(1);
    expect(systemTexts(a, second.thread.id)[0]).toContain('Daily budget of 10 tokens is used up');
    expect(await a.scheduler.isQueued(second.taskId)).toBe(true);

    a.config.set(configWith({ dailyBudgetTokens: 1_000_000 }));
    await a.scheduler.resumeQueued();

    expect(a.runner.live.map((p) => p.spec.taskId)).toEqual([second.taskId]);
  });

  it('resumes the next day because usage counts from local midnight', async () => {
    const a = app();
    a.config.set(configWith({ dailyBudgetTokens: 10 }));
    const first = await createTaskInNewThread(a);
    await a.runner.forTask(first.taskId)?.succeed(2);
    const second = await createTaskInNewThread(a);
    expect(a.runner.live).toHaveLength(0);

    a.clock.advanceMinutes(48 * 60);
    await a.scheduler.resumeQueued();

    expect(a.runner.live.map((p) => p.spec.taskId)).toEqual([second.taskId]);
  });

  it('pauses dispatcher turns too, with one message per thread and day', async () => {
    const a = app();
    a.config.set(configWith({ dailyBudgetTokens: 10 }));
    const first = await createTaskInNewThread(a);
    await a.runner.forTask(first.taskId)?.succeed(2);

    const posted = await a.postOwnerMessage.execute({ text: 'status?' });
    await a.postOwnerMessage.execute({ threadId: posted.threadId, text: 'hello?' });

    expect(a.runner.forThread(posted.threadId, 'dispatcher')).toBeUndefined();
    expect(systemTexts(a, posted.threadId)).toHaveLength(1);

    a.config.set(configWith({ dailyBudgetTokens: 1_000_000 }));
    await a.scheduler.resumeQueued();
    expect(a.runner.forThread(posted.threadId, 'dispatcher')?.spec.firstMessage).toContain(
      'status?\n\nhello?',
    );
  });
});

describe("RunScheduler reset of today's usage (LIM-04)", () => {
  it('starts queued work at once and counts only runs started after the reset', async () => {
    const a = app();
    a.config.set(configWith({ dailyBudgetTokens: 10 }));
    const first = await createTaskInNewThread(a);
    await a.runner.forTask(first.taskId)?.succeed(1.5);
    const second = await createTaskInNewThread(a);
    expect(a.runner.live).toHaveLength(0);

    a.clock.advanceMinutes(1);
    const usage = await a.resetDailyUsage.execute();

    expect(usage).toMatchObject({ todayTokens: 0, paused: false });
    expect(a.runner.live.map((p) => p.spec.taskId)).toEqual([second.taskId]);
    expect((await a.getOverview.execute()).usage).toMatchObject({ todayTokens: 0, paused: false });
  });

  it('announces a later exhaustion again to a thread that was told before the reset', async () => {
    const a = app();
    a.config.set(configWith({ dailyBudgetTokens: 10 }));
    const first = await createTaskInNewThread(a);
    await a.runner.forTask(first.taskId)?.succeed(1.5);
    const second = await createTaskInNewThread(a);
    expect(systemTexts(a, second.thread.id)).toHaveLength(1);

    a.clock.advanceMinutes(1);
    await a.resetDailyUsage.execute();
    a.clock.advanceMinutes(1);
    await a.runner.forTask(second.taskId)?.succeed(2);
    await a.scheduler.requestWorkerRun(second.taskId);

    expect(
      systemTexts(a, second.thread.id).filter((text) => text.includes('Daily budget')),
    ).toHaveLength(2);
  });
});

describe('RunScheduler expired claude login', () => {
  const expired = {
    status: 'failed',
    summary: 'Login expired',
    details: [],
    loginExpired: true,
  } as const;

  it.each(['codex', 'agy'] as const)('still starts a %s task', async (provider) => {
    const a = app();
    a.connections.cached.set('claude', expired);
    const thread = await a.seed.thread();
    a.db.tables.threads.set(thread.id, { ...thread, provider });

    const created = await a.createTask.execute(a.identity.dispatcher(thread.id), {
      title: 'Add endpoint',
      description: 'Add a health endpoint.',
    });
    await a.scheduler.requestWorkerRun(created.taskId);

    expect(a.runner.live.map((p) => p.spec.provider)).toEqual([provider]);
    expect(systemTexts(a, thread.id).join()).not.toContain('login has expired');
  });

  it('holds only agy runs while the agy login is expired, and names agy', async () => {
    let dead = true;
    const a = app({ executorLoginExpired: (provider) => provider === 'agy' && dead });
    const thread = await a.seed.thread();
    a.db.tables.threads.set(thread.id, { ...thread, provider: 'agy' });
    const held = await a.createTask.execute(a.identity.dispatcher(thread.id), {
      title: 'Add endpoint',
      description: 'Add a health endpoint.',
    });
    await a.scheduler.requestWorkerRun(held.taskId);
    const other = await createTaskInNewThread(a);
    await a.scheduler.requestWorkerRun(other.taskId);

    expect(a.runner.live.map((p) => p.spec.taskId)).toEqual([other.taskId]);
    expect(systemTexts(a, thread.id).join()).toContain('agy login has expired');

    dead = false;
    await a.runner.forTask(other.taskId)?.succeed(1);
    await a.scheduler.resumeQueued();

    expect(a.runner.live.map((p) => p.spec.taskId)).toContain(held.taskId);
  });

  it('keeps the run that found the agy login dead in the queue', async () => {
    let dead = false;
    const a = app({ executorLoginExpired: (provider) => provider === 'agy' && dead });
    a.config.set(configWith({ autoContinueRuns: 2 }));
    const thread = await a.seed.thread();
    a.db.tables.threads.set(thread.id, { ...thread, provider: 'agy' });
    const { taskId } = await a.createTask.execute(a.identity.dispatcher(thread.id), {
      title: 'Add endpoint',
      description: 'Add a health endpoint.',
    });
    await a.scheduler.requestWorkerRun(taskId);

    dead = true;
    await a.runner.forTask(taskId)?.exit({ type: 'exit', code: null, message: 'no login' });
    await vi.waitFor(async () => expect(await a.scheduler.isQueued(taskId)).toBe(true));
    expect(systemTexts(a, thread.id).join()).toContain('agy login has expired');
  });

  it('starts nothing, keeps the work queued and tells the thread once', async () => {
    const a = app();
    a.connections.cached.set('claude', expired);

    const { taskId, thread } = await createTaskInNewThread(a);
    await a.scheduler.requestWorkerRun(taskId);

    expect(a.runner.processes).toHaveLength(0);
    expect(await a.scheduler.isQueued(taskId)).toBe(true);
    expect(systemTexts(a, thread.id)).toHaveLength(1);
    expect(systemTexts(a, thread.id)[0]).toContain('claude login has expired');

    a.connections.cached.set('claude', { status: 'ok', summary: 'Logged in', details: [] });
    await a.scheduler.resumeQueued();

    expect(a.runner.live.map((p) => p.spec.taskId)).toEqual([taskId]);
  });

  it('tells the same thread again when the expiry recurs the same day', async () => {
    const a = app();
    a.connections.cached.set('claude', expired);
    const { taskId, thread } = await createTaskInNewThread(a);
    expect(systemTexts(a, thread.id)).toHaveLength(1);
    expect(await a.scheduler.isQueued(taskId)).toBe(true);

    a.connections.cached.set('claude', { status: 'ok', summary: 'Logged in', details: [] });
    await a.scheduler.resumeQueued();
    expect(a.runner.live.map((p) => p.spec.taskId)).toEqual([taskId]);

    a.connections.cached.set('claude', expired);
    await a.scheduler.requestDispatcherTurn(thread.id);

    expect(a.runner.forThread(thread.id, 'dispatcher')).toBeUndefined();
    const notices = systemTexts(a, thread.id).filter((t) => t.includes('claude login has expired'));
    expect(notices).toHaveLength(2);
  });

  it('holds dispatcher turns too', async () => {
    const a = app();
    a.connections.cached.set('claude', expired);

    const posted = await a.postOwnerMessage.execute({ text: 'status?' });

    expect(a.runner.forThread(posted.threadId, 'dispatcher')).toBeUndefined();
    expect(systemTexts(a, posted.threadId)).toHaveLength(1);
  });

  it('does not stop work for a failed probe that is not an expiry', async () => {
    const a = app();
    a.connections.cached.set('claude', { status: 'failed', summary: 'timeout', details: [] });

    const { taskId } = await createTaskInNewThread(a);

    expect(a.runner.live.map((p) => p.spec.taskId)).toEqual([taskId]);
  });
});

describe('RunScheduler dispatcher turns (DSP-04)', () => {
  it('runs turns of one thread one at a time and later messages in the next turn', async () => {
    const a = app();
    const posted = await a.postOwnerMessage.execute({ text: 'first' });
    await a.postOwnerMessage.execute({ threadId: posted.threadId, text: 'second' });
    await a.scheduler.requestDispatcherTurn(posted.threadId);

    expect(a.runner.processes).toHaveLength(1);
    expect(a.runner.processes[0]?.spec.firstMessage).toContain('first');
    expect(a.runner.processes[0]?.spec.firstMessage).not.toContain('second');

    await a.runner.processes[0]?.succeed();

    expect(a.runner.processes).toHaveLength(2);
    expect(a.runner.processes[1]?.spec.firstMessage).toContain('second');
    expect(a.messagesOf(posted.threadId).map((m) => m.body.delivery)).toEqual([
      'delivered',
      'delivered',
    ]);

    await a.runner.processes[1]?.succeed();
    expect(a.runner.processes).toHaveLength(2);
  });

  it('runs turns of different threads in parallel and takes no worker slot', async () => {
    const a = app();
    const { taskId } = await createTaskInNewThread(a);
    const one = await a.postOwnerMessage.execute({ text: 'thread one' });
    const two = await a.postOwnerMessage.execute({ text: 'thread two' });

    expect(a.runner.live.map((p) => p.spec.role).sort()).toEqual([
      'dispatcher',
      'dispatcher',
      'worker',
    ]);
    expect(a.runner.forThread(one.threadId, 'dispatcher')).toBeDefined();
    expect(a.runner.forThread(two.threadId, 'dispatcher')).toBeDefined();
    expect(a.runner.forTask(taskId)).toBeDefined();
  });

  it('starts the dispatcher in the repository without stdin kept open and resumes its session', async () => {
    const a = app();
    const posted = await a.postOwnerMessage.execute({ text: 'one' });
    const process = a.runner.processes[0];
    expect(process?.spec).toMatchObject({
      role: 'dispatcher',
      cwd: '/jarvis/repo',
      keepStdinOpen: false,
      threadId: posted.threadId,
      model: 'sonnet',
    });
    expect(process?.spec.taskId).toBeUndefined();
    expect(process?.spec.resumeSessionId).toBeUndefined();
    await process?.reportSession('claude-d1');
    await process?.succeed();

    await a.postOwnerMessage.execute({ threadId: posted.threadId, text: 'two' });

    expect(a.runner.processes[1]?.spec.resumeSessionId).toBe('claude-d1');
  });
});

describe('RunScheduler start failures', () => {
  const seeded = async (a: TestApp) => {
    const { task } = await a.seed.task({ stage: 'Context' });
    return { taskId: task.id, thread: { id: task.threadId } };
  };

  const noClone = () =>
    new NonRetryableStartError(
      'task targets "o/r" but clone-on-demand is not configured',
      'set up clone-on-demand',
    );

  it('fails the task once on a start no retry can fix, says what to fix and stops scheduling it', async () => {
    const a = app();
    a.worktrees.failNext(noClone(), 10);

    const { taskId, thread } = await seeded(a);
    await a.scheduler.requestWorkerRun(taskId, 'resume');
    await a.scheduler.requestWorkerRun(taskId, 'resume');
    await a.scheduler.resumeQueued();

    expect(a.task(taskId).stage).toBe('Failed');
    expect(a.task(taskId).reason).toContain('clone-on-demand is not configured');
    expect(await a.scheduler.isQueued(taskId)).toBe(false);
    expect(systemTexts(a, thread.id).filter((t) => t.startsWith('Could not start'))).toEqual([
      'Could not start the run: task targets "o/r" but clone-on-demand is not configured. Fix: set up clone-on-demand, then press Retry.',
    ]);
    expect(a.runner.processes).toHaveLength(0);
  });

  it('starts again on the owner Retry once the cause is fixed', async () => {
    const a = app();
    a.worktrees.failNext(noClone());
    const { taskId } = await seeded(a);
    await a.scheduler.requestWorkerRun(taskId);
    expect(a.task(taskId).stage).toBe('Failed');

    await a.retryStage.execute(taskId);

    expect(a.runner.processes.map((p) => p.spec.taskId)).toEqual([taskId]);
    expect(a.task(taskId).stage).toBe('Context');
  });

  it('keeps a message an ending run did not take and starts the next run with it', async () => {
    const a = app();
    const { task } = await a.seed.task({ stage: 'Context' });
    await a.scheduler.requestWorkerRun(task.id);
    const first = a.runner.forTask(task.id)!;
    first.closing = true;

    await a.postOwnerMessage.execute({ threadId: task.threadId, text: 'one last thing' });
    const owner = () => a.messagesOf(task.threadId).find((m) => m.kind === 'owner');
    expect(owner()).toMatchObject({ body: { delivery: 'queued' } });

    await first.succeed();

    const next = a.runner.forTask(task.id)!;
    expect(next).not.toBe(first);
    expect(next.spec.firstMessage).toContain('one last thing');
  });

  it('hands a message queued for the worker to the dispatcher when the worker cannot start', async () => {
    const a = app();
    a.worktrees.failNext(noClone());
    const { task } = await a.seed.task({ stage: 'Context' });
    const thread = { id: task.threadId };
    const taskId = task.id;
    await a.postOwnerMessage.execute({ threadId: thread.id, text: 'hello worker' });

    expect(a.task(taskId).stage).toBe('Failed');
    const queuedForWorker = a
      .messagesOf(thread.id)
      .filter((m) => m.kind === 'owner' && m.body.delivery === 'queued' && m.taskId === taskId);
    expect(queuedForWorker).toHaveLength(0);
    const sent = a.messagesOf(thread.id).find((m) => m.kind === 'owner');
    expect(sent).toMatchObject({ taskId: null, body: { text: 'hello worker' } });
    expect(a.runner.processes.map((p) => p.spec.role)).toEqual(['dispatcher']);
    expect(systemTexts(a, thread.id)).toContain(
      "The worker can't start, so your message went to Jarvis.",
    );
  });

  it('says a transient start error once, not on every attempt', async () => {
    const a = app();
    a.worktrees.failNext(new Error('disk is busy'), 3);
    const { thread, taskId } = await seeded(a);
    await a.scheduler.requestWorkerRun(taskId, 'resume');
    await a.scheduler.requestWorkerRun(taskId, 'resume');

    expect(a.task(taskId).stage).not.toBe('Failed');
    expect(
      systemTexts(a, thread.id).filter((t) => t === 'Could not start the run: disk is busy'),
    ).toHaveLength(1);
  });
});

describe('RunScheduler auto-continue', () => {
  const MAX_TURNS = {
    type: 'result',
    subtype: 'error_max_turns',
    costUsd: 0.1,
    turns: 60,
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
  } as const;

  async function setup(stage: TaskStage = 'Implementing', cap = 3) {
    const a = app();
    a.config.set(configWith({ autoContinueRuns: cap }));
    const { thread, taskId } = await createTaskInNewThread(a);
    setStage(a, taskId, stage);
    return { a, thread, taskId };
  }
  function setStage(a: TestApp, taskId: string, stage: TaskStage): void {
    a.db.tables.tasks.set(taskId, { ...a.task(taskId), stage });
  }
  const continuing = (a: TestApp, threadId: string) =>
    systemTexts(a, threadId).filter((t) => t.startsWith('Continuing'));
  const journalOf = (a: TestApp, taskId: string) =>
    a.db.tables.journal.filter((e) => e.taskId === taskId && e.type === 'auto_continued');

  it('starts the next run after a completed run in Implementing and says so', async () => {
    const { a, thread, taskId } = await setup();

    await a.runner.forTask(taskId)?.succeed();

    expect(a.runner.live.map((p) => p.spec.taskId)).toEqual([taskId]);
    expect(a.runner.processes).toHaveLength(2);
    expect(continuing(a, thread.id)).toEqual([
      `Continuing ${taskId} in a new run: the worker ended its run at stage Implementing without waiting on anyone (auto-continue 1/3).`,
    ]);
    expect(journalOf(a, taskId)).toHaveLength(1);
  });

  it('does not continue a run of one turn: the worker had nothing left to do', async () => {
    const { a, thread, taskId } = await setup();

    await a.runner.forTask(taskId)?.exit({ ...MAX_TURNS, subtype: 'success', turns: 1 });

    expect(a.runner.processes).toHaveLength(1);
    expect(continuing(a, thread.id)).toEqual([]);
  });

  it('continues after a run that hit its turn limit', async () => {
    const { a, taskId } = await setup('Reviewing');

    await a.runner.forTask(taskId)?.exit(MAX_TURNS);

    expect(a.runner.processes).toHaveLength(2);
    expect(a.runner.live).toHaveLength(1);
  });

  it('does not continue after a stopped run', async () => {
    const { a, taskId } = await setup();

    await a.runner.forTask(taskId)?.exit({ type: 'stopped' });

    expect(a.runner.processes).toHaveLength(1);
    expect(a.runner.live).toEqual([]);
  });

  it('retries a run that crashed after it got going', async () => {
    const { a, taskId } = await setup();

    a.clock.advanceMinutes(5);
    await a.runner.forTask(taskId)?.exit({ type: 'exit', code: 137 });

    expect(a.runner.processes).toHaveLength(2);
    expect(a.runner.live).toHaveLength(1);
  });

  it('does not retry a run that crashed at once: it would crash again', async () => {
    const { a, taskId } = await setup();

    await a.runner.forTask(taskId)?.exit({ type: 'exit', code: 1 });

    expect(a.runner.processes).toHaveLength(1);
    expect(a.runner.live).toEqual([]);
  });

  describe('after a subscription rate limit', () => {
    const RATE_LIMITED = { type: 'rate_limited', message: 'usage limit reached' } as const;

    it('waits for the window to reset, says when, then continues by itself', async () => {
      const { a, thread, taskId } = await setup();
      const resetsAt = new Date(Date.parse(a.clock.now()) + 60 * 60_000).toISOString();
      a.db.tables.providerLimits.set('claude:subscription', {
        fiveHour: { utilization: 1, resetsAt, status: 'rejected' },
        sevenDay: null,
        observedAt: a.clock.now(),
      });

      await a.runner.forTask(taskId)?.exit(RATE_LIMITED);

      expect(a.runner.live).toEqual([]);
      expect(await a.scheduler.isQueued(taskId)).toBe(true);
      expect(
        systemTexts(a, thread.id).some((t) =>
          t.includes('continues by itself after the limit resets'),
        ),
      ).toBe(true);

      // Past the 30-minute fallback: only the stored reset time keeps the run waiting.
      a.clock.advanceMinutes(45);
      await a.scheduler.resumeQueued();
      expect(a.runner.live).toEqual([]);

      a.clock.advanceMinutes(18);
      await a.scheduler.resumeQueued();
      expect(a.runner.live.map((p) => p.spec.taskId)).toEqual([taskId]);
      expect(await a.scheduler.isQueued(taskId)).toBe(false);
    });

    it('stops for the owner after three rate-limited runs in a row', async () => {
      const { a, thread, taskId } = await setup();

      for (let i = 0; i < 3; i++) {
        await a.runner.forTask(taskId)?.exit(RATE_LIMITED);
        a.clock.advanceMinutes(40);
        await a.scheduler.resumeQueued();
      }
      await a.runner.forTask(taskId)?.exit(RATE_LIMITED);
      a.clock.advanceMinutes(40);
      await a.scheduler.resumeQueued();

      expect(a.runner.processes).toHaveLength(4);
      expect(a.runner.live).toEqual([]);
      expect(systemTexts(a, thread.id).at(-1)).toContain(
        'hit the subscription limit 3 times in a row',
      );
    });

    it('an owner message cancels the wait and starts the run now', async () => {
      const { a, taskId } = await setup();

      await a.runner.forTask(taskId)?.exit(RATE_LIMITED);
      await a.scheduler.requestWorkerRun(taskId, 'resume');

      expect(a.runner.live).toHaveLength(1);
      a.clock.advanceMinutes(40);
      await a.scheduler.resumeQueued();
      expect(a.runner.processes).toHaveLength(2);
    });
  });

  it.each<TaskStage>(['Blocked', 'PR Open', 'Spec Review'])(
    'does not continue in %s',
    async (stage) => {
      const { a, taskId } = await setup();
      setStage(a, taskId, stage);

      await a.runner.forTask(taskId)?.succeed();

      expect(a.runner.processes).toHaveLength(1);
    },
  );

  it('does not continue while a permission of the task is pending', async () => {
    const { a, thread, taskId } = await setup();
    const now = a.clock.now();
    a.db.tables.permissions.set('perm-1', {
      id: 'perm-1',
      runId: 'r',
      threadId: thread.id,
      taskId,
      tool: 'Bash',
      description: 'x',
      input: {},
      status: 'pending',
      requestedAt: now,
      expiresAt: now,
      decidedAt: null,
    });

    await a.runner.forTask(taskId)?.succeed();

    expect(a.runner.processes).toHaveLength(1);
  });

  it('does not continue when the limit is 0', async () => {
    const { a, taskId } = await setup('Implementing', 0);

    await a.runner.forTask(taskId)?.succeed();

    expect(a.runner.processes).toHaveLength(1);
  });

  it('stops at the cap and tells the owner to write to the thread', async () => {
    const { a, thread, taskId } = await setup('Implementing', 2);

    await a.runner.forTask(taskId)?.succeed();
    await a.runner.forTask(taskId)?.succeed();
    expect(a.runner.processes).toHaveLength(3);
    await a.runner.forTask(taskId)?.succeed();

    expect(a.runner.processes).toHaveLength(3);
    expect(a.runner.live).toEqual([]);
    expect(systemTexts(a, thread.id).at(-1)).toBe(
      `${taskId} stopped at stage Implementing and auto-continue is used up (2/2): write to the thread to continue.`,
    );
  });

  it('counts again from zero when the stage changed', async () => {
    const { a, taskId } = await setup('Implementing', 1);

    await a.runner.forTask(taskId)?.succeed();
    setStage(a, taskId, 'Reviewing');
    await a.runner.forTask(taskId)?.succeed();

    expect(a.runner.processes).toHaveLength(3);
    expect(journalOf(a, taskId)).toHaveLength(2);
  });

  it('counts again from zero when the owner retries or answers (requestWorkerRun)', async () => {
    const { a, taskId } = await setup('Implementing', 1);

    await a.runner.forTask(taskId)?.succeed();
    await a.runner.forTask(taskId)?.succeed();
    expect(a.runner.live).toEqual([]);
    await a.scheduler.requestWorkerRun(taskId, 'retry');
    await a.runner.forTask(taskId)?.succeed();

    expect(journalOf(a, taskId)).toHaveLength(2);
  });

  it('counts again from zero after an owner message', async () => {
    const { a, thread, taskId } = await setup('Implementing', 1);

    await a.runner.forTask(taskId)?.succeed();
    await a.postOwnerMessage.execute({ threadId: thread.id, text: 'carry on' });
    await a.runner.forTask(taskId)?.succeed();
    await a.runner.forTask(taskId)?.succeed();

    expect(journalOf(a, taskId)).toHaveLength(2);
  });
});
