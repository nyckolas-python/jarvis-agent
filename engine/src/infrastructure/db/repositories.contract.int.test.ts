// One set of scenarios, run against the in-memory fakes and against Postgres, so the two cannot drift apart.
import { describe, expect, it } from 'vitest';
import type { RunEventBody } from '../../application/ports/agent-runner.js';
import type { Watch } from '../../application/ports/watch-repository.js';
import type { Repositories } from '../../application/ports/unit-of-work.js';
import { InMemoryDatabase } from '../../application/testing/in-memory-database.js';
import { inMemoryRepositories } from '../../application/testing/in-memory-repositories.js';
import {
  createTask,
  createThread,
  requestPermission,
  startRun,
  taskEvent,
  transition,
  type Message,
  type Run,
  type Task,
} from '../../domain/index.js';
import { useTestDatabase } from '../../../test/db.js';

/** A minute offset from a fixed start, as the ISO string the domain uses. */
const at = (minutes: number): string => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();

const THREAD = 'th-1';

async function seedThread(repos: Repositories, id = THREAD): Promise<void> {
  await repos.threads.save(createThread({ id, title: `Thread ${id}`, at: at(0) }));
}

async function seedTask(
  repos: Repositories,
  id: string,
  patch: Partial<Task> = {},
  threadId = THREAD,
): Promise<Task> {
  const task = {
    ...createTask({ id, threadId, title: id, branch: `jarvis/${id}`, at: at(0) }),
    ...patch,
  };
  await repos.tasks.save(task);
  return task;
}

function message(id: string, patch: Partial<Message> = {}): Message {
  return {
    id,
    threadId: THREAD,
    taskId: null,
    kind: 'jarvis',
    body: { text: id },
    at: at(0),
    answer: null,
    answeredAt: null,
    ...patch,
  };
}

async function seedRun(repos: Repositories, id: string, patch: Partial<Run> = {}): Promise<Run> {
  const sessionId = `s-${id}`;
  await repos.sessions.save({
    id: sessionId,
    role: 'worker',
    threadId: THREAD,
    taskId: null,
    provider: 'claude',
    providerSessionId: null,
  });
  const run = {
    ...startRun({ id, sessionId, role: 'worker', threadId: THREAD, taskId: null, at: at(0) }),
    ...patch,
  };
  await repos.runs.save(run);
  return run;
}

const text = (value: string): RunEventBody => ({ kind: 'text', payload: { text: value } });

function contract(name: string, make: () => Repositories): void {
  describe(`repositories (${name})`, () => {
    describe('threads', () => {
      it('returns null for an unknown id, stores and updates a thread', async () => {
        const repos = make();
        expect(await repos.threads.get('nope')).toBeNull();
        const thread = createThread({ id: 'th-1', title: 'First', at: at(0) });
        await repos.threads.save(thread);
        expect(await repos.threads.get('th-1')).toEqual(thread);
        const touched = { ...thread, title: 'Renamed', updatedAt: at(5) };
        await repos.threads.save(touched);
        expect(await repos.threads.get('th-1')).toEqual(touched);
      });

      it('lists threads most recently active first, ties by id', async () => {
        const repos = make();
        expect(await repos.threads.list()).toEqual([]);
        const thread = (id: string, minutes: number) =>
          createThread({ id, title: id, at: at(minutes) });
        await repos.threads.save(thread('th-b', 5));
        await repos.threads.save(thread('th-new', 9));
        await repos.threads.save(thread('th-a', 5));
        await repos.threads.save(thread('th-old', 1));

        expect((await repos.threads.list()).map((t) => t.id)).toEqual([
          'th-new',
          'th-a',
          'th-b',
          'th-old',
        ]);
      });
    });

    describe('deleting a message', () => {
      it('removes exactly that row, so a queued owner message leaves the worker queue', async () => {
        const repos = make();
        await seedThread(repos);
        const task = await seedTask(repos, 'T-1');
        const queued = { text: 'go', delivery: 'queued' };
        await repos.messages.add(message('m-1', { kind: 'owner', taskId: task.id, body: queued }));
        await repos.messages.add(message('m-2', { kind: 'owner', taskId: task.id, body: queued }));

        await repos.messages.delete('m-1');
        await repos.messages.delete('m-missing');

        expect(await repos.messages.get('m-1')).toBeNull();
        expect((await repos.messages.queuedWorkerInput(task.id)).map((m) => m.id)).toEqual(['m-2']);
      });
    });

    describe('deleting a thread', () => {
      it('removes the thread with its tasks, runs, events, journal, permissions, watches and messages, and nothing else', async () => {
        const repos = make();
        await seedThread(repos);
        await seedThread(repos, 'th-2');
        const task = await seedTask(repos, 'T-1');
        await seedTask(repos, 'T-2', {}, 'th-2');
        await repos.journal.append(taskEvent(task.id, 'created', at(0), 'system'));
        await repos.messages.add(message('m-1', { taskId: task.id }));
        await seedRun(repos, 'r-1', { taskId: task.id });
        await repos.runs.appendEvent('r-1', text('hi'), at(1));

        await repos.threads.deleteWithContents(THREAD);

        expect(await repos.threads.get(THREAD)).toBeNull();
        expect(await repos.tasks.get(task.id)).toBeNull();
        expect(await repos.journal.list(task.id)).toEqual([]);
        expect(await repos.messages.listByThread(THREAD)).toEqual([]);
        expect(await repos.runs.get('r-1')).toBeNull();
        expect(await repos.runs.events('r-1')).toEqual([]);
        expect(await repos.threads.get('th-2')).not.toBeNull();
        expect(await repos.tasks.get('T-2')).not.toBeNull();
      });
    });

    describe('review register (ADR-0037)', () => {
      const tokens = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 };
      const round = (id: string, taskId: string) => ({
        id,
        taskId,
        number: 1,
        headSha: 'abc',
        status: 'closed' as const,
        verdict: 'fail' as const,
        reviewers: [
          { role: 'spec' as const, provider: 'claude' as const, model: 'opus', outcome: 'ok' },
        ],
        tokens,
        startedAt: at(1),
      });
      const finding = (id: string, taskId: string) => ({
        id,
        taskId,
        role: 'bugs' as const,
        provider: 'claude' as const,
        model: 'opus',
        severity: 'must' as const,
        category: 'logic' as const,
        file: 'a.ts',
        startLine: 1,
        endLine: 2,
        description: 'off by one',
        status: 'open' as const,
        firstRound: 1,
        lastRound: 1,
        reopened: false,
        duplicateOf: null,
      });

      it('keeps rounds and findings, counts tokens and finds repeats in other tasks', async () => {
        const repos = make();
        await seedThread(repos);
        await seedTask(repos, 'T-1');
        await seedTask(repos, 'T-2');
        await repos.reviews.addRound(round('T-1:1', 'T-1'));
        await repos.reviews.saveFindings([finding('F-2', 'T-1'), finding('F-1', 'T-1')]);
        await repos.reviews.saveFindings([{ ...finding('F-2', 'T-1'), status: 'fixed' }]);

        expect(await repos.reviews.listRounds('T-1')).toEqual([round('T-1:1', 'T-1')]);
        expect((await repos.reviews.listFindings('T-1')).map((f) => [f.id, f.status])).toEqual([
          ['F-1', 'open'],
          ['F-2', 'fixed'],
        ]);
        expect(await repos.reviews.recurring('T-2', 5)).toEqual([
          { category: 'logic', file: 'a.ts', tasks: 1 },
        ]);
        expect(await repos.reviews.recurring('T-1', 5)).toEqual([]);
        expect(await repos.runs.tokensSince(at(0))).toBe(15);

        await repos.threads.deleteWithContents(THREAD);
        expect(await repos.reviews.listRounds('T-1')).toEqual([]);
        expect(await repos.reviews.listFindings('T-1')).toEqual([]);
      });
    });

    describe('tasks', () => {
      it('hands out sequential T-<n> ids', async () => {
        const repos = make();
        expect([
          await repos.tasks.nextId(),
          await repos.tasks.nextId(),
          await repos.tasks.nextId(),
        ]).toEqual(['T-1', 'T-2', 'T-3']);
      });

      it('round-trips every field and updates in place', async () => {
        const repos = make();
        await seedThread(repos);
        const task = await seedTask(repos, 'T-1', {
          pr: { number: 7, url: 'https://github.com/o/r/pull/7' },
          counters: { checkRetries: 1, ciFixRounds: 2, reviewRounds: 3 },
          workerSessionId: 'sess-1',
          reason: 'because',
          targetRepo: { owner: 'owner', name: 'name' },
        });
        expect(await repos.tasks.get('T-1')).toEqual(task);
        expect(await repos.tasks.get('T-9')).toBeNull();

        const { task: moved } = transition(task, 'Context', { cause: 'worker_started', at: at(3) });
        await repos.tasks.save(moved);
        expect(await repos.tasks.get('T-1')).toEqual(moved);
      });

      it('finds the non-terminal task of a thread and lists active tasks oldest first', async () => {
        const repos = make();
        await seedThread(repos);
        await seedThread(repos, 'th-2');
        await seedTask(repos, 'T-1', { stage: 'Done', startedAt: at(1) });
        await seedTask(repos, 'T-2', { stage: 'Implementing', startedAt: at(30) });
        await seedTask(
          repos,
          'T-3',
          { stage: 'Blocked', resumeStage: 'Context', startedAt: at(10) },
          'th-2',
        );
        await seedTask(repos, 'T-4', { stage: 'Cancelled', startedAt: at(2) }, 'th-2');

        expect((await repos.tasks.activeForThread(THREAD))?.id).toBe('T-2');
        expect((await repos.tasks.activeForThread('th-2'))?.id).toBe('T-3');
        expect(await repos.tasks.activeForThread('th-3')).toBeNull();
        expect((await repos.tasks.listActive()).map((t) => t.id)).toEqual(['T-3', 'T-2']);
      });

      it('lists every task, finished ones too, and the tasks of one thread, oldest first', async () => {
        const repos = make();
        await seedThread(repos);
        await seedThread(repos, 'th-2');
        await seedTask(repos, 'T-1', { stage: 'Done', startedAt: at(30) });
        await seedTask(repos, 'T-2', { stage: 'Implementing', startedAt: at(10) });
        await seedTask(repos, 'T-3', { stage: 'Cancelled', startedAt: at(20) }, 'th-2');

        expect((await repos.tasks.listAll()).map((t) => t.id)).toEqual(['T-2', 'T-3', 'T-1']);
        expect((await repos.tasks.listByThread(THREAD)).map((t) => t.id)).toEqual(['T-2', 'T-1']);
        expect((await repos.tasks.listByThread('th-2')).map((t) => t.id)).toEqual(['T-3']);
        expect(await repos.tasks.listByThread('th-9')).toEqual([]);
      });
    });

    describe('messages', () => {
      it('stores, reads and updates a message (answer, delivery)', async () => {
        const repos = make();
        await seedThread(repos);
        await seedTask(repos, 'T-1');
        const card = message('m-1', {
          kind: 'question',
          taskId: 'T-1',
          body: { question: 'Which?' },
        });
        await repos.messages.add(card);
        expect(await repos.messages.get('m-1')).toEqual(card);
        expect(await repos.messages.get('nope')).toBeNull();

        const answered = { ...card, answer: { text: 'This one' }, answeredAt: at(4) };
        await repos.messages.save(answered);
        expect(await repos.messages.get('m-1')).toEqual(answered);
      });

      it('finds the status card and the permission card', async () => {
        const repos = make();
        await seedThread(repos);
        await seedTask(repos, 'T-1');
        await seedTask(repos, 'T-2');
        await repos.messages.add(message('m-1', { kind: 'status', taskId: 'T-1' }));
        await repos.messages.add(message('m-2', { kind: 'status', taskId: 'T-2' }));
        await repos.messages.add(
          message('m-3', { kind: 'permission', taskId: 'T-1', body: { permissionId: 'p-1' } }),
        );
        await repos.messages.add(
          message('m-4', { kind: 'permission', taskId: 'T-1', body: { permissionId: 'p-2' } }),
        );

        expect((await repos.messages.statusCardOf('T-1'))?.id).toBe('m-1');
        expect(await repos.messages.statusCardOf('T-3')).toBeNull();
        expect((await repos.messages.permissionCardOf('p-2'))?.id).toBe('m-4');
        expect(await repos.messages.permissionCardOf('p-9')).toBeNull();
      });

      it('lists unanswered cards of a task, oldest first', async () => {
        const repos = make();
        await seedThread(repos);
        await seedTask(repos, 'T-1');
        await seedTask(repos, 'T-2');
        await repos.messages.add(message('late', { kind: 'decision', taskId: 'T-1', at: at(9) }));
        await repos.messages.add(message('early', { kind: 'question', taskId: 'T-1', at: at(2) }));
        await repos.messages.add(
          message('done', {
            kind: 'decision',
            taskId: 'T-1',
            at: at(1),
            answer: {},
            answeredAt: at(3),
          }),
        );
        await repos.messages.add(message('plain', { kind: 'jarvis', taskId: 'T-1', at: at(1) }));
        await repos.messages.add(message('other', { kind: 'decision', taskId: 'T-2', at: at(1) }));

        expect((await repos.messages.openCards('T-1')).map((m) => m.id)).toEqual(['early', 'late']);
      });

      it('returns queued owner input for a worker and for a dispatcher, oldest first', async () => {
        const repos = make();
        await seedThread(repos);
        await seedThread(repos, 'th-2');
        await seedTask(repos, 'T-1');
        const owner = (id: string, minutes: number, patch: Partial<Message> = {}): Message =>
          message(id, {
            kind: 'owner',
            at: at(minutes),
            body: { text: id, delivery: 'queued' },
            ...patch,
          });
        await repos.messages.add(owner('w2', 8, { taskId: 'T-1' }));
        await repos.messages.add(owner('w1', 3, { taskId: 'T-1' }));
        await repos.messages.add(
          owner('w-delivered', 2, { taskId: 'T-1', body: { text: 'x', delivery: 'delivered' } }),
        );
        await repos.messages.add(owner('w-jarvis', 1, { taskId: 'T-1', kind: 'jarvis' }));
        await repos.messages.add(owner('d2', 7));
        await repos.messages.add(owner('d1', 5));
        await repos.messages.add(
          owner('d-delivered', 4, { body: { text: 'x', delivery: 'delivered' } }),
        );
        await repos.messages.add(owner('d-other-thread', 6, { threadId: 'th-2' }));

        expect((await repos.messages.queuedWorkerInput('T-1')).map((m) => m.id)).toEqual([
          'w1',
          'w2',
        ]);
        expect((await repos.messages.queuedDispatcherInput(THREAD)).map((m) => m.id)).toEqual([
          'd1',
          'd2',
        ]);
        expect((await repos.messages.queuedDispatcherInput('th-2')).map((m) => m.id)).toEqual([
          'd-other-thread',
        ]);
        expect(await repos.messages.threadsWithQueuedDispatcherInput()).toEqual([THREAD, 'th-2']);
      });

      it('lists the messages of one thread oldest first', async () => {
        const repos = make();
        await seedThread(repos);
        await seedThread(repos, 'th-2');
        await repos.messages.add(message('late', { at: at(9) }));
        await repos.messages.add(message('early', { at: at(1) }));
        await repos.messages.add(message('elsewhere', { threadId: 'th-2', at: at(5) }));

        expect((await repos.messages.listByThread(THREAD)).map((m) => m.id)).toEqual([
          'early',
          'late',
        ]);
        expect(await repos.messages.listByThread('th-9')).toEqual([]);
      });

      it('finds the threads that have an unanswered card, with or without a task', async () => {
        const repos = make();
        for (const id of ['th-1', 'th-2', 'th-3', 'th-4']) await seedThread(repos, id);
        await seedTask(repos, 'T-1', {}, 'th-1');
        await repos.messages.add(
          message('c1', { kind: 'decision', taskId: 'T-1', threadId: 'th-1', at: at(7) }),
        );
        await repos.messages.add(
          message('c2', { kind: 'permission', threadId: 'th-2', at: at(3) }),
        );
        await repos.messages.add(
          message('answered', {
            kind: 'question',
            threadId: 'th-3',
            answer: {},
            answeredAt: at(4),
          }),
        );
        await repos.messages.add(message('plain', { kind: 'jarvis', threadId: 'th-4' }));
        // A card of a cancelled task takes no answer, so its thread waits for nobody.
        await seedTask(repos, 'T-4', { stage: 'Cancelled' }, 'th-4');
        await repos.messages.add(
          message('dead', { kind: 'question', taskId: 'T-4', threadId: 'th-4', at: at(1) }),
        );

        expect(await repos.messages.threadsWithOpenCards()).toEqual(['th-2', 'th-1']);
      });
    });

    describe('journal', () => {
      it('lists the events of one task in the order they were appended', async () => {
        const repos = make();
        await seedThread(repos);
        await seedTask(repos, 'T-1');
        await seedTask(repos, 'T-2');
        const first = taskEvent('T-1', 'task_created', at(0), 'agent', { title: 'x' });
        const second = taskEvent('T-1', 'stage_changed', at(1), 'system', {
          from: 'Intake',
          to: 'Context',
        });
        await repos.journal.append(first);
        await repos.journal.append(taskEvent('T-2', 'note', at(1), 'owner'));
        await repos.journal.append(second);
        expect(await repos.journal.list('T-1')).toEqual([first, second]);
        expect(await repos.journal.list('T-9')).toEqual([]);
      });

      it('numbers rows with a growing seq, per task oldest first and across tasks newest first', async () => {
        const repos = make();
        await seedThread(repos);
        await seedTask(repos, 'T-1');
        await seedTask(repos, 'T-2');
        const a = taskEvent('T-1', 'task_created', at(0), 'agent', { title: 'x' });
        const b = taskEvent('T-2', 'note', at(1), 'owner');
        const c = taskEvent('T-1', 'stage_changed', at(2), 'system', { to: 'Context' });
        for (const event of [a, b, c]) await repos.journal.append(event);

        const own = await repos.journal.entries('T-1');
        expect(own).toMatchObject([a, c]);
        expect(own[0]?.seq).toBeLessThan(own[1]?.seq ?? 0);

        const recent = await repos.journal.recent(2);
        expect(recent).toMatchObject([c, b]);
        expect(recent[0]?.seq).toBe(own[1]?.seq);
        expect(recent[0]?.seq).toBeGreaterThan(recent[1]?.seq ?? Infinity);
        expect(await repos.journal.recent(10)).toHaveLength(3);
        expect(await repos.journal.entries('T-9')).toEqual([]);
      });
    });

    describe('sessions', () => {
      it('stores a session, updates the CLI session id and finds the dispatcher of a thread', async () => {
        const repos = make();
        await seedThread(repos);
        await seedTask(repos, 'T-1');
        const worker = {
          id: 's-w',
          role: 'worker',
          threadId: THREAD,
          taskId: 'T-1',
          provider: 'claude',
          providerSessionId: null,
        } as const;
        const dispatcher = {
          id: 's-d',
          role: 'dispatcher',
          threadId: THREAD,
          taskId: null,
          provider: 'claude',
          providerSessionId: null,
        } as const;
        await repos.sessions.save(worker);
        expect(await repos.sessions.dispatcherOf(THREAD)).toBeNull();
        await repos.sessions.save(dispatcher);
        expect(await repos.sessions.dispatcherOf(THREAD)).toEqual(dispatcher);
        expect(await repos.sessions.dispatcherOf('th-2')).toBeNull();

        await repos.sessions.save({
          ...dispatcher,
          provider: 'claude',
          providerSessionId: 'claude-123',
        });
        expect((await repos.sessions.get('s-d'))?.providerSessionId).toBe('claude-123');
        expect(await repos.sessions.get('nope')).toBeNull();
        expect(await repos.sessions.get('s-w')).toEqual(worker);
      });
    });

    describe('provider limits', () => {
      it('keeps the windows of each provider apart', async () => {
        const repos = make();
        const fiveHour = { utilization: 0.07, resetsAt: at(5), status: 'allowed' };
        const limits = { fiveHour, sevenDay: null, observedAt: at(1) };
        await repos.providerLimits.save('claude', limits);
        expect(await repos.providerLimits.get('claude')).toEqual(limits);
        expect(await repos.providerLimits.get('codex')).toBeNull();
      });
    });

    describe('runs', () => {
      it('round-trips a run with usage and an exit code', async () => {
        const repos = make();
        await seedThread(repos);
        const run = await seedRun(repos, 'r-1', {
          status: 'failed',
          finishedAt: at(9),
          costUsd: 0.42,
          turns: 5,
          usage: { input: 10, output: 20, cacheRead: 3_000_000_000, cacheWrite: 40 },
          stopReason: 'error',
          modelUsage: {
            'claude-opus': {
              input: 10,
              output: 20,
              cacheRead: 3_000_000_000,
              cacheWrite: 40,
              costUsd: 0.42,
            },
          },
          exitCode: 1,
          error: 'boom',
        });
        expect(await repos.runs.get('r-1')).toEqual(run);
        expect(await repos.runs.get('nope')).toBeNull();
      });

      it('knows whether a dispatcher run is going and lists running runs', async () => {
        const repos = make();
        await seedThread(repos);
        await seedThread(repos, 'th-2');
        expect(await repos.runs.dispatcherBusy(THREAD)).toBe(false);
        await seedRun(repos, 'r-w', { role: 'worker' });
        expect(await repos.runs.dispatcherBusy(THREAD)).toBe(false);
        await seedRun(repos, 'r-d', { role: 'dispatcher' });
        expect(await repos.runs.dispatcherBusy(THREAD)).toBe(true);
        expect(await repos.runs.dispatcherBusy('th-2')).toBe(false);
        await seedRun(repos, 'r-done', { status: 'completed' });

        expect((await repos.runs.listRunning()).map((r) => r.id).sort()).toEqual(['r-d', 'r-w']);
        const done = await repos.runs.get('r-d');
        await repos.runs.save({ ...done!, status: 'completed', finishedAt: at(2) });
        expect(await repos.runs.dispatcherBusy(THREAD)).toBe(false);
      });

      it('lists the runs of a task oldest first', async () => {
        const repos = make();
        await seedThread(repos);
        await seedTask(repos, 'T-1');
        await seedRun(repos, 'r-b', { taskId: 'T-1', startedAt: at(20) });
        await seedRun(repos, 'r-a', { taskId: 'T-1', startedAt: at(10) });
        await seedRun(repos, 'r-x', { taskId: null, startedAt: at(1) });
        expect((await repos.runs.listByTask('T-1')).map((r) => r.id)).toEqual(['r-a', 'r-b']);
      });

      it('lists the runs of a session oldest first and finds the newest run of a role', async () => {
        const repos = make();
        await seedThread(repos);
        expect(await repos.runs.latestOfRole('worker')).toBeNull();
        await seedRun(repos, 'r-late', { startedAt: at(20), role: 'dispatcher' });
        await seedRun(repos, 'r-early', { startedAt: at(5), role: 'worker' });
        await repos.runs.save({
          ...startRun({
            id: 'r-again',
            sessionId: 's-r-early',
            role: 'worker',
            threadId: THREAD,
            taskId: null,
            at: at(30),
          }),
        });

        expect((await repos.runs.listBySession('s-r-early')).map((r) => r.id)).toEqual([
          'r-early',
          'r-again',
        ]);
        expect(await repos.runs.listBySession('nope')).toEqual([]);
        expect((await repos.runs.latestOfRole('worker'))?.id).toBe('r-again');
        expect((await repos.runs.latestOfRole('dispatcher'))?.id).toBe('r-late');
      });

      it('totals the runs and cost of every task, leaving out runs without a task', async () => {
        const repos = make();
        await seedThread(repos);
        await seedTask(repos, 'T-1');
        await seedTask(repos, 'T-2');
        await seedRun(repos, 'r-1', { taskId: 'T-1', costUsd: 0.5 });
        await seedRun(repos, 'r-2', { taskId: 'T-1', costUsd: 0.25 });
        await seedRun(repos, 'r-3', { taskId: 'T-2', costUsd: 2 });
        await seedRun(repos, 'r-4', { taskId: null, costUsd: 9 });

        const totals = await repos.runs.totalsByTask();

        expect(new Map(totals)).toEqual(
          new Map([
            ['T-1', { runCount: 2, costUsd: 0.75, tokens: expect.any(Number) }],
            ['T-2', { runCount: 1, costUsd: 2, tokens: expect.any(Number) }],
          ]),
        );
      });

      it('splits the cost since a moment by role (every role present) and by task, dearest first', async () => {
        const repos = make();
        await seedThread(repos);
        await seedTask(repos, 'T-1');
        await seedTask(repos, 'T-2');
        expect(await repos.runs.usageSince(at(0))).toEqual({
          byRole: { dispatcher: 0, worker: 0 },
          byTask: [],
        });
        await seedRun(repos, 'r-old', { taskId: 'T-1', startedAt: at(0), costUsd: 100 });
        await seedRun(repos, 'r-1', { taskId: 'T-1', startedAt: at(10), costUsd: 0.5 });
        await seedRun(repos, 'r-2', { taskId: 'T-2', startedAt: at(11), costUsd: 1.5 });
        await seedRun(repos, 'r-3', { taskId: 'T-1', startedAt: at(12), costUsd: 0.25 });
        await seedRun(repos, 'r-d', { role: 'dispatcher', startedAt: at(13), costUsd: 0.125 });

        expect(await repos.runs.usageSince(at(10))).toEqual({
          byRole: { dispatcher: 0.125, worker: 2.25 },
          byTask: [
            { taskId: 'T-2', costUsd: 1.5 },
            { taskId: 'T-1', costUsd: 0.75 },
          ],
        });
      });

      it('returns the events after a seq in order', async () => {
        const repos = make();
        await seedThread(repos);
        await seedRun(repos, 'r-1');
        await seedRun(repos, 'r-2');
        for (const word of ['a', 'b', 'c']) await repos.runs.appendEvent('r-1', text(word), at(1));
        await repos.runs.appendEvent('r-2', text('other'), at(1));

        const seqs = async (afterSeq?: number) =>
          (await repos.runs.events('r-1', afterSeq)).map((e) => e.seq);
        expect(await seqs()).toEqual([0, 1, 2]);
        expect(await seqs(-1)).toEqual([0, 1, 2]);
        expect(await seqs(0)).toEqual([1, 2]);
        expect(await seqs(2)).toEqual([]);
        expect(await repos.runs.events('r-9')).toEqual([]);
        expect((await repos.runs.events('r-1', 1))[0]).toEqual({
          kind: 'text',
          payload: { text: 'c' },
          seq: 2,
          runId: 'r-1',
          at: at(1),
        });
      });

      describe('usage report', () => {
        const usage = (input: number) => ({
          input,
          output: input * 2,
          cacheRead: 3,
          cacheWrite: 4,
        });
        const WINDOW = { from: '2026-01-01T00:00:00.000Z', to: '2026-01-03T00:00:00.000Z' };

        async function seedReportRuns(repos: Repositories): Promise<void> {
          await seedThread(repos);
          await seedTask(repos, 'T-1');
          await seedTask(repos, 'T-2', { stage: 'Done' });
          for (const id of ['s-a', 's-b']) {
            await repos.sessions.save({
              id,
              role: 'worker',
              threadId: THREAD,
              taskId: null,
              provider: 'claude',
              providerSessionId: null,
            });
          }
          const opus = { 'claude-opus': { ...usage(10), costUsd: 1 } };
          const mixed = {
            'claude-opus': { ...usage(1), costUsd: 0.5 },
            'claude-haiku': { ...usage(2), costUsd: 0.25 },
          };
          // Two sessions, three runs; r-3 starts after UTC midnight and is still running.
          await seedRun(repos, 'r-1', {
            sessionId: 's-a',
            taskId: 'T-1',
            startedAt: '2026-01-01T23:30:00.000Z',
            finishedAt: '2026-01-01T23:31:00.000Z',
            status: 'completed',
            stopReason: 'success',
            costUsd: 1,
            turns: 3,
            usage: usage(10),
            modelUsage: opus,
          });
          await seedRun(repos, 'r-2', {
            sessionId: 's-a',
            taskId: 'T-1',
            startedAt: '2026-01-02T00:30:00.000Z',
            finishedAt: '2026-01-02T00:30:30.000Z',
            status: 'failed',
            stopReason: 'error',
            costUsd: 0.75,
            turns: 2,
            usage: usage(3),
            modelUsage: mixed,
          });
          await seedRun(repos, 'r-3', {
            sessionId: 's-b',
            taskId: 'T-2',
            startedAt: '2026-01-02T12:00:00.000Z',
            costUsd: 0.5,
            turns: 1,
            usage: usage(5),
          });
          // Outside the window: before `from`, and exactly at `to` (excluded).
          await seedRun(repos, 'r-old', { startedAt: '2025-12-31T23:59:59.000Z', costUsd: 100 });
          await seedRun(repos, 'r-edge', { startedAt: WINDOW.to, costUsd: 100 });
        }

        it('groups by session with summed tokens, role, thread and task', async () => {
          const repos = make();
          await seedReportRuns(repos);

          const { rows, total } = await repos.runs.usageReport(WINDOW, 'session');

          expect(rows).toEqual([
            {
              key: 's-a',
              role: 'worker',
              threadId: THREAD,
              taskId: 'T-1',
              runs: 2,
              costUsd: 1.75,
              turns: 5,
              tokens: { input: 13, output: 26, cacheRead: 6, cacheWrite: 8 },
              stopReasons: { success: 1, error: 1 },
              durationMs: 90_000,
            },
            {
              key: 's-b',
              role: 'worker',
              threadId: THREAD,
              taskId: 'T-2',
              runs: 1,
              costUsd: 0.5,
              turns: 1,
              tokens: { input: 5, output: 10, cacheRead: 3, cacheWrite: 4 },
              stopReasons: { running: 1 },
              durationMs: 0,
            },
          ]);
          expect(total).toEqual({
            runs: 3,
            costUsd: 2.25,
            turns: 6,
            tokens: { input: 18, output: 36, cacheRead: 9, cacheWrite: 12 },
            stopReasons: { success: 1, error: 1, running: 1 },
            durationMs: 90_000,
          });
        });

        it('buckets by the UTC day of started_at, oldest day first', async () => {
          const repos = make();
          await seedReportRuns(repos);

          const { rows } = await repos.runs.usageReport(WINDOW, 'day');

          expect(rows.map((r) => [r.key, r.runs, r.costUsd])).toEqual([
            ['2026-01-01', 1, 1],
            ['2026-01-02', 2, 1.25],
          ]);
        });

        it('groups by task with its stage, leaving task-less runs to the total', async () => {
          const repos = make();
          await seedReportRuns(repos);
          await seedRun(repos, 'r-none', { startedAt: '2026-01-02T01:00:00.000Z', costUsd: 7 });

          const { rows, total } = await repos.runs.usageReport(WINDOW, 'task');

          expect(rows.map((r) => [r.key, r.stage, r.costUsd])).toEqual([
            ['T-1', 'Intake', 1.75],
            ['T-2', 'Done', 0.5],
          ]);
          expect(total.runs).toBe(4);
          expect(total.costUsd).toBeCloseTo(9.25);
        });

        it('groups by model from the per-run model_usage, and counts a run once in the total', async () => {
          const repos = make();
          await seedReportRuns(repos);

          const { rows, total } = await repos.runs.usageReport(WINDOW, 'model');

          expect(rows.map((r) => [r.key, r.runs, r.costUsd, r.tokens.input, r.turns])).toEqual([
            ['claude-opus', 2, 1.5, 11, 0],
            ['claude-haiku', 1, 0.25, 2, 0],
          ]);
          expect(rows[0]?.stopReasons).toEqual({ success: 1, error: 1 });
          expect(total.runs).toBe(3);
        });

        it('lists the recorded model ids, the most recently used first', async () => {
          const repos = make();
          await seedReportRuns(repos);

          expect(await repos.runs.recentModelIds(10)).toHaveLength(2);
          expect(await repos.runs.recentModelIds(1)).toHaveLength(1);
        });

        it('returns no rows and a zero total for an empty window', async () => {
          const repos = make();
          await seedReportRuns(repos);

          const empty = { from: '2030-01-01T00:00:00.000Z', to: '2030-01-02T00:00:00.000Z' };
          for (const groupBy of ['day', 'session', 'task', 'model'] as const) {
            const { rows, total } = await repos.runs.usageReport(empty, groupBy);
            expect(rows).toEqual([]);
            expect(total.runs).toBe(0);
            expect(total.stopReasons).toEqual({});
          }
        });
      });

      it('sums the tokens of runs started at or after a moment, cache reads at a tenth', async () => {
        const repos = make();
        await seedThread(repos);
        const tokens = (input: number, output: number, cacheWrite: number, cacheRead: number) => ({
          input,
          output,
          cacheWrite,
          cacheRead,
        });
        expect(await repos.runs.tokensSince(at(0))).toBe(0);
        await seedRun(repos, 'r-1', { startedAt: at(0), usage: tokens(100, 200, 300, 400) });
        await seedRun(repos, 'r-2', { startedAt: at(10), usage: tokens(1, 2, 3, 4) });
        await seedRun(repos, 'r-3', { startedAt: at(20), usage: tokens(10, 20, 30, 40) });
        expect(await repos.runs.tokensSince(at(10))).toBeCloseTo(70.4);
        expect(await repos.runs.tokensSince(at(0))).toBeCloseTo(710.4);
        expect(await repos.runs.tokensSince(at(21))).toBe(0);
      });

      it('keeps every budget reset and reports the latest', async () => {
        const repos = make();
        expect(await repos.budgetResets.latest()).toBeNull();
        await repos.budgetResets.append(at(5));
        await repos.budgetResets.append(at(10));
        await repos.budgetResets.append(at(30));
        expect(await repos.budgetResets.latest()).toBe(at(30));
      });

      it('numbers the events of each run 0, 1, 2 and returns the newest as the last event', async () => {
        const repos = make();
        await seedThread(repos);
        await seedRun(repos, 'r-1');
        await seedRun(repos, 'r-2');
        expect(await repos.runs.lastEvent('r-1')).toBeNull();

        const a = await repos.runs.appendEvent('r-1', text('a'), at(1));
        await repos.runs.appendEvent('r-2', text('other run'), at(1));
        const b = await repos.runs.appendEvent(
          'r-1',
          {
            kind: 'tool_use',
            payload: { toolUseId: 'u1', name: 'Bash', input: { command: 'ls' } },
            parentToolUseId: 'p1',
          },
          at(2),
        );
        const c = await repos.runs.appendEvent('r-1', text('c'), at(3));

        expect([a.seq, b.seq, c.seq]).toEqual([0, 1, 2]);
        expect(a).toEqual({
          kind: 'text',
          payload: { text: 'a' },
          seq: 0,
          runId: 'r-1',
          at: at(1),
        });
        expect(b.parentToolUseId).toBe('p1');
        expect(await repos.runs.lastEvent('r-1')).toEqual(c);
        expect((await repos.runs.lastEvent('r-2'))?.seq).toBe(0);
      });

      it('lists the newest events of the wanted kinds, newest first', async () => {
        const repos = make();
        await seedThread(repos);
        await seedRun(repos, 'r-1');
        await seedRun(repos, 'r-2');
        const tool = (id: string): RunEventBody => ({
          kind: 'tool_use',
          payload: { toolUseId: id, name: 'Edit', input: { file_path: 'a.ts' } },
        });
        await repos.runs.appendEvent('r-1', text('a'), at(1));
        await repos.runs.appendEvent('r-1', tool('u1'), at(2));
        await repos.runs.appendEvent('r-1', text('b'), at(3));
        await repos.runs.appendEvent('r-1', { kind: 'system', payload: { subtype: 's' } }, at(4));
        await repos.runs.appendEvent('r-2', text('other'), at(5));

        const seqs = async (kinds: RunEventBody['kind'][], limit: number) =>
          (await repos.runs.lastEventsOfKinds('r-1', kinds, limit)).map((e) => e.seq);
        expect(await seqs(['text'], 1)).toEqual([2]);
        expect(await seqs(['text', 'tool_use'], 5)).toEqual([2, 1, 0]);
        expect(await seqs(['error'], 1)).toEqual([]);
        expect(await seqs([], 1)).toEqual([]);
      });

      it('returns only the step calls and their results, keeping only the usage block of the content', async () => {
        const repos = make();
        await seedThread(repos);
        await seedRun(repos, 'r-1');
        await seedRun(repos, 'r-2');
        await seedRun(repos, 'r-3');
        const use = (toolUseId: string, name: string, parentToolUseId?: string): RunEventBody => ({
          kind: 'tool_use',
          payload: { toolUseId, name, input: { skill: 'zod' } },
          ...(parentToolUseId === undefined ? {} : { parentToolUseId }),
        });
        const answer = (
          toolUseId: string,
          isError = false,
          content = 'long output',
        ): RunEventBody => ({
          kind: 'tool_result',
          payload: { toolUseId, content, isError },
        });
        const usage = '<usage>subagent_tokens: 30406\ntool_uses: 8\nduration_ms: 14318</usage>';
        await repos.runs.appendEvent('r-1', use('a1', 'Agent'), at(1));
        await repos.runs.appendEvent('r-1', use('b1', 'Bash'), at(2));
        await repos.runs.appendEvent('r-1', use('s1', 'Skill', 'a1'), at(3));
        await repos.runs.appendEvent('r-1', answer('b1'), at(4));
        await repos.runs.appendEvent('r-1', answer('s1'), at(5));
        await repos.runs.appendEvent('r-1', text('a'), at(6));
        await repos.runs.appendEvent(
          'r-1',
          answer('a1', true, `long report\nagentId: x\n${usage}`),
          at(7),
        );
        // The same tool use id in another run is not a step call there.
        await repos.runs.appendEvent('r-2', use('a1', 'Bash'), at(8));
        await repos.runs.appendEvent('r-2', answer('a1'), at(9));
        await repos.runs.appendEvent('r-3', use('t1', 'Task'), at(10));

        const found = await repos.runs.stepEvents(['r-1', 'r-2', 'r-3']);

        expect([...found.keys()].sort()).toEqual(['r-1', 'r-3']);
        expect(found.get('r-1')?.map((e) => e.seq)).toEqual([0, 2, 4, 6]);
        expect(found.get('r-1')?.[1]).toMatchObject({ parentToolUseId: 'a1', at: at(3) });
        expect(found.get('r-1')?.[3]).toEqual({
          kind: 'tool_result',
          payload: { toolUseId: 'a1', content: usage, isError: true },
          seq: 6,
          runId: 'r-1',
          at: at(7),
        });
        expect(found.get('r-3')?.map((e) => e.seq)).toEqual([0]);
        expect((await repos.runs.stepEvents([])).size).toBe(0);
      });

      it('counts failed tool calls and Jarvis refusal codes, never their content (ADR-0034)', async () => {
        const repos = make();
        await seedThread(repos);
        await seedRun(repos, 'r-1');
        await seedRun(repos, 'r-2');
        const call = async (
          runId: string,
          id: string,
          name: string,
          content: string,
          isError: boolean,
          minute: number,
        ) => {
          await repos.runs.appendEvent(
            runId,
            { kind: 'tool_use', payload: { toolUseId: id, name, input: { secret: 'IN-MARK' } } },
            at(minute),
          );
          await repos.runs.appendEvent(
            runId,
            { kind: 'tool_result', payload: { toolUseId: id, content, isError } },
            at(minute + 1),
          );
        };
        await call('r-1', 'b1', 'Bash', 'OUT-MARK exit 1', true, 1);
        await call('r-1', 'b2', 'Bash', 'OUT-MARK exit 2', true, 3);
        await call('r-1', 'b3', 'Bash', 'fine', false, 5);
        await call(
          'r-1',
          'j1',
          'mcp__jarvis__open_pr',
          '{"ok":false,"reason":"checks_failed","tail":"OUT-MARK"}',
          false,
          7,
        );
        await call('r-1', 'j2', 'mcp__jarvis__open_pr', '{"ok": true, "number": 3}', false, 9);
        await call(
          'r-1',
          'j3',
          'mcp__jarvis__post_update',
          '{"ok":false,"reason":"Not A Code"}',
          false,
          11,
        );
        // Not a Jarvis tool: its "ok": false is not a refusal.
        await call('r-2', 'x1', 'mcp__other__tool', '{"ok":false,"reason":"nope"}', false, 13);

        const found = await repos.runs.toolFailures(['r-1', 'r-2']);

        expect([...found].sort((a, b) => a.tool.localeCompare(b.tool))).toEqual([
          { runId: 'r-1', tool: 'Bash', errors: 2, refusals: {} },
          { runId: 'r-1', tool: 'mcp__jarvis__open_pr', errors: 0, refusals: { checks_failed: 1 } },
        ]);
        expect(JSON.stringify(found)).not.toMatch(/MARK/);
        expect(await repos.runs.toolFailures([])).toEqual([]);
      });
    });

    describe('permissions', () => {
      it('stores requests, updates a decision and lists the pending ones oldest first', async () => {
        const repos = make();
        await seedThread(repos);
        await seedRun(repos, 'r-1');
        const request = (id: string, minutes: number) =>
          requestPermission({
            id,
            runId: 'r-1',
            threadId: THREAD,
            taskId: null,
            tool: 'Bash',
            description: `run ${id}`,
            input: { command: 'npm test', nested: { a: [1, 2] } },
            at: at(minutes),
            timeoutMinutes: 30,
          });
        const late = request('p-late', 9);
        const early = request('p-early', 2);
        const decided = request('p-decided', 1);
        await repos.permissions.save(late);
        await repos.permissions.save(early);
        await repos.permissions.save(decided);
        await repos.permissions.save({ ...decided, status: 'allow', decidedAt: at(2) });

        expect(await repos.permissions.get('p-early')).toEqual(early);
        expect((await repos.permissions.get('p-decided'))?.status).toBe('allow');
        expect(await repos.permissions.get('nope')).toBeNull();
        expect((await repos.permissions.listPending()).map((p) => p.id)).toEqual([
          'p-early',
          'p-late',
        ]);
      });

      it('lists the requests of one task oldest first (ADR-0034)', async () => {
        const repos = make();
        await seedThread(repos);
        await seedTask(repos, 'T-1');
        await seedRun(repos, 'r-1');
        const request = (id: string, taskId: string | null, minutes: number) =>
          requestPermission({
            id,
            runId: 'r-1',
            threadId: THREAD,
            taskId,
            tool: 'Bash',
            description: `run ${id}`,
            input: {},
            at: at(minutes),
            timeoutMinutes: 30,
          });
        await repos.permissions.save(request('p-2', 'T-1', 5));
        await repos.permissions.save(request('p-1', 'T-1', 1));
        await repos.permissions.save(request('p-x', null, 2));

        expect((await repos.permissions.listByTask('T-1')).map((p) => p.id)).toEqual([
          'p-1',
          'p-2',
        ]);
        expect(await repos.permissions.listByTask('T-9')).toEqual([]);
      });
    });

    describe('watches', () => {
      const watch = (taskId: string, patch: Partial<Watch> = {}): Watch => ({
        taskId,
        prNumber: 12,
        state: null,
        lastCheckedAt: null,
        summary: null,
        lastGreen: null,
        rerunHeadSha: null,
        ...patch,
      });

      it('round-trips state and summary and updates in place', async () => {
        const repos = make();
        await seedThread(repos);
        await seedTask(repos, 'T-1', { stage: 'PR Open' });
        const first = watch('T-1');
        await repos.watches.save(first);
        expect(await repos.watches.get('T-1')).toEqual(first);
        expect(await repos.watches.get('T-9')).toBeNull();

        const polled = watch('T-1', {
          state: {
            headSha: 'abc',
            checks: [{ id: 1, status: 'completed', conclusion: 'success' }],
            reviews: [{ id: 2, state: 'approved' }],
            seenCommentIds: ['98', '99'],
          },
          lastCheckedAt: at(5),
          summary: {
            headSha: 'abc',
            checks: [{ name: 'ci', status: 'passed', url: null }],
            earlierChecks: [],
            ciGreen: true,
            review: 'approved',
            comments: [
              { id: '99', author: 'rev', body: 'lgtm', handling: 'pending', ignoredBecause: null },
            ],
          } as unknown as Watch['summary'],
          lastGreen: { headSha: 'abc', checkNames: ['ci'] },
          rerunHeadSha: 'abc',
        });
        await repos.watches.save(polled);
        expect(await repos.watches.get('T-1')).toEqual(polled);
      });

      it('lists only watches of unfinished tasks, oldest task first', async () => {
        const repos = make();
        await seedThread(repos);
        // Created oldest first: the fake lists in insertion order, Postgres sorts by task start.
        await seedTask(repos, 'T-2', { stage: 'Done', startedAt: at(1) });
        await seedTask(repos, 'T-3', { stage: 'Fixing', startedAt: at(10) });
        await seedTask(repos, 'T-1', { stage: 'PR Open', startedAt: at(20) });
        for (const id of ['T-2', 'T-3', 'T-1']) await repos.watches.save(watch(id));
        expect((await repos.watches.listActive()).map((w) => w.taskId)).toEqual(['T-3', 'T-1']);
      });
    });
  });
}

contract('in-memory fake', () => inMemoryRepositories(new InMemoryDatabase()));

const pg = useTestDatabase();
contract('Postgres', () => pg.repos);
