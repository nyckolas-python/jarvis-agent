import { ProviderNameSchema, type ProviderName } from '@jarvis/shared';
import {
  canStartRun,
  canTransition,
  elapsedMs,
  type Task,
  quotaGroup,
} from '../../domain/index.js';
import { NonRetryableStartError } from '../errors.js';
import { ownerInputText } from './owner-input.js';
import type { BodyOf } from '../conversation/message-bodies.js';
import type { ThreadMessages } from '../conversation/thread-messages.js';
import type { ConnectionChecks } from '../ports/connection-checks.js';
import type { DevServerManager } from '../ports/dev-server.js';
import type { QueuedWorkerRun, RunCoordinator, WorkerRunReason } from '../ports/run-coordinator.js';
import { transact, type Notifiers } from '../transaction.js';
import { startOfLocalDay } from './local-day.js';
import { usageWindowStart } from './usage-window.js';
import type { LiveRun, LiveRuns } from './live-runs.js';
import { StartRun, type StartRunDeps } from './start-run.js';

export interface RunSchedulerDeps extends Omit<StartRunDeps, 'notifiers'> {
  readonly notifiers: Omit<Notifiers, 'runs'>;
  readonly messages: ThreadMessages;
  readonly liveRuns: LiveRuns;
  /** The last claude probe; a run never starts while it says the login has expired. */
  readonly connections: Pick<ConnectionChecks, 'last'>;
  /** The same for the other executors: an expired login holds only that executor's runs. */
  readonly executorLoginExpired?: (provider: ProviderName) => boolean;
  /** ADR-0014: a dev server must not outlive the run that leased it. */
  readonly devServers: Pick<DevServerManager, 'stop'>;
}

/** Stages where a worker that ended its run has work left and nobody to wait for. */
const AUTO_CONTINUE_STAGES: readonly Task['stage'][] = [
  'Context',
  'Implementing',
  'Reviewing',
  'Fixing',
];

/** Stages where the task still belongs to a run or waits on someone; any other stage is the end of it. */
const WAITING_OR_WORKING: readonly Task['stage'][] = [
  ...AUTO_CONTINUE_STAGES,
  'Intake',
  'Blocked',
  'Spec Review',
  'Verifying',
  'PR Open',
];

/**
 * An ending the worker chose (a result), a cap it ran into (turns, budget) or a crash (the process
 * died, or the CLI ended with an error) is continued at once. A subscription rate limit is
 * continued too, but only once the window resets (`deferUntilReset`).
 */
function continuable(status: string, stopReason: string | null): boolean {
  if (status === 'completed') return true;
  if (status === 'failed') return stopReason === 'killed' || stopReason === 'error';
  return status === 'limit_reached' && (stopReason === 'max_turns' || stopReason === 'budget');
}

/** Rate-limited runs resumed in a row before the owner decides: the reset time may be wrong. */
const RATE_LIMIT_RESUMES = 3;
/** When the CLI gave no reset time for the exhausted window. */
const RATE_LIMIT_FALLBACK_MS = 30 * 60_000;
/** After the reset, so the first request lands in the new window. */
const RATE_LIMIT_MARGIN_MS = 2 * 60_000;

type FillResult = 'idle' | 'budget_reached';

/** How the owner logs each executor in again. */
const LOGIN_HINT: Record<ProviderName, string> = {
  claude: 'run `claude` and /login on the machine',
  codex: 'run `codex login` on the machine',
  agy: 'run `agy login` on the machine',
};

/**
 * Decides when `claude` processes start (DSP-08, LIM-04, LIM-05).
 *  - Worker work (task start / resume / retry) waits in a FIFO queue for one of
 *    `limits.maxConcurrentWorkers` slots; the limit is read each time a slot is handed out.
 *  - Dispatcher turns take no slot but run one at a time per thread.
 *  - Nothing of a provider starts while its login has expired (dispatcher turns are claude's); the
 *    work stays queued and the thread is told once per day. Other providers' work goes on.
 *  - Before every start the day's estimated cost is checked; when the budget is used up nothing
 *    starts, the thread is told once per day, and the work stays queued until `resumeQueued()`.
 * All decisions run one after another, so asking twice can never start two processes.
 */
export class RunScheduler implements RunCoordinator {
  private readonly workerQueue: QueuedWorkerRun[] = [];
  private readonly dispatcherPending = new Set<string>();
  /** Thread id -> the day (local midnight) it was last told the budget is used up. */
  private readonly budgetNoticeDay = new Map<string, string>();
  /** `provider:thread` -> the day that thread was last told the provider's login has expired. */
  private readonly loginNoticeDay = new Map<string, string>();
  /** Task id -> the last transient start error said in its thread; the same error is said once. */
  private readonly startErrorSaid = new Map<string, string>();
  /**
   * Task id -> the auto-continued runs in a row at one stage. In memory on purpose: a restart
   * forgets it, which only grants a few more continuations. Reset when the stage changes or the
   * owner writes to the task (`deliverToWorker`).
   */
  private readonly autoContinued = new Map<string, { stage: Task['stage']; count: number }>();
  /**
   * Task id -> when its rate-limited worker continues. In memory: a restart forgets it, and `ResumeAfterRestart` picks the task up instead.
   * Dropped by any owner input, a stop, or a run that is not rate limited.
   */
  private readonly deferred = new Map<string, string>();
  /** Task id -> rate-limited worker runs in a row, so a limit that keeps coming back stops for the owner. */
  private readonly rateLimitStreak = new Map<string, number>();
  /**
   * Tasks whose next run must start as soon as the live one exits: the task was given a new session
   * while the process of the old one was still finishing its turn. In memory: a restart ends the old
   * process anyway and `ResumeAfterRestart` starts the task.
   */
  private readonly afterExit = new Set<string>();
  private readonly startRun: StartRun;
  private readonly notifiers: Notifiers;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: RunSchedulerDeps) {
    this.notifiers = { ...deps.notifiers, runs: this };
    this.startRun = new StartRun({ ...deps, notifiers: this.notifiers });
  }

  requestDispatcherTurn(threadId: string): Promise<void> {
    return this.exclusive(async () => {
      this.dispatcherPending.add(threadId);
      const result = await this.fill();
      if (!this.dispatcherPending.has(threadId)) return;
      if (this.loginExpired('claude')) await this.noticeLoginExpired('claude', threadId, null);
      else if (result === 'budget_reached') await this.noticeBudgetReached(threadId, null);
    });
  }

  /** Start, resume and retry all mean "run this task when a slot is free"; the task's stage tells the worker which. */
  requestWorkerRun(taskId: string, reason: WorkerRunReason = 'start'): Promise<void> {
    return this.exclusive(() => {
      // An owner answer, a decision or a retry is fresh input: auto-continue starts over.
      this.autoContinued.delete(taskId);
      this.forgetRateLimit(taskId);
      return this.enqueueWorker(taskId, reason);
    });
  }

  /**
   * The body of `requestWorkerRun`, for callers that already hold the lock. `quiet`: the caller
   * says why the task waits itself (an owner message, see `deliverToWorker`).
   */
  private async enqueueWorker(
    taskId: string,
    reason: WorkerRunReason,
    quiet = false,
  ): Promise<void> {
    if (this.positionOf(taskId) >= 0) return;
    const live = this.deps.liveRuns.workerOf(taskId);
    if (live !== undefined) {
      if (await this.isOutdated(live, taskId)) this.afterExit.add(taskId);
      return;
    }
    this.workerQueue.push({ taskId, reason, since: this.deps.clock.now() });
    const result = await this.fill();
    if (this.positionOf(taskId) < 0) return;
    const task = await this.deps.uow.run((tx) => tx.tasks.get(taskId));
    if (task === null) return;
    if (!task.held && this.loginExpired(task.provider)) {
      await this.noticeLoginExpired(task.provider, task.threadId, taskId);
    } else if (result === 'budget_reached') {
      await this.noticeBudgetReached(task.threadId, taskId);
    } else if (!quiet) {
      await this.postSystem(task.threadId, taskId, `Queued — ${await this.waitState(task)}`);
    }
  }

  /** The live process belongs to a session the task has left; it must not get the task's new input. */
  private async isOutdated(live: LiveRun, taskId: string): Promise<boolean> {
    const task = await this.deps.uow.run((tx) => tx.tasks.get(taskId));
    return task !== null && task.workerSessionId !== live.sessionId;
  }

  /**
   * Why a queued task has not started, in the owner's words: on hold, or which worker holds the
   * slot it waits for.
   */
  private async waitState(task: Task): Promise<string> {
    if (task.held) return 'on hold until you resume it';
    const position = this.positionOf(task.id) + 1;
    const busy = await this.deps.uow.run(async (tx) => {
      const lines: string[] = [];
      for (const id of this.deps.liveRuns.workerTaskIds()) {
        const running = await tx.tasks.get(id);
        lines.push(running === null ? id : `${running.id}, ${running.stage}`);
      }
      return lines;
    });
    const slot = busy.length === 0 ? '' : ` (in use: ${busy.join('; ')})`;
    return `position ${position} in the queue, waiting for a free worker slot${slot}`;
  }

  /** Start whatever fits now. Called after a run exits and by the timer that watches the budget. */
  resumeQueued(): Promise<void> {
    return this.exclusive(async () => {
      await this.releaseDeferred();
      await this.fill();
    });
  }

  /** The owner reset today's usage: announce a later exhaustion again and start what fits now. */
  budgetWasReset(): Promise<void> {
    return this.exclusive(async () => {
      this.budgetNoticeDay.clear();
      await this.fill();
    });
  }

  /**
   * DSP-04: an owner reply reaches the task's worker, in the current run or the next one. When
   * nothing is running there is no next run unless one is asked for — a task parked in a stage
   * nobody is watching would hold the message for good, and the owner would get silence back.
   * So input with no live worker starts a run, which reads it on the way in (`StartRun.worker`).
   */
  deliverToWorker(taskId: string): Promise<void> {
    return this.exclusive(async () => {
      this.autoContinued.delete(taskId);
      this.forgetRateLimit(taskId);
      const live = this.deps.liveRuns.workerOf(taskId);
      if (live?.handle == null) {
        const waiting = await this.deps.uow.run((tx) => tx.messages.queuedWorkerInput(taskId));
        if (waiting.length === 0) return;
        await this.enqueueWorker(taskId, 'resume', true);
        // Every owner message gets an answer at once: if no worker took it, say why and what helps.
        if (this.positionOf(taskId) < 0) return;
        const task = await this.deps.uow.run((tx) => tx.tasks.get(taskId));
        if (task === null) return;
        await this.postSystem(
          task.threadId,
          taskId,
          `Your message waits for the worker of ${task.id}: ${await this.waitState(task)}. "Send now" hands it to the dispatcher instead.`,
        );
        return;
      }
      if (await this.isOutdated(live, taskId)) {
        // The message stays queued: the run of the new session reads it on the way in.
        this.afterExit.add(taskId);
        return;
      }
      const { handle } = live;
      await transact(this.tx(), async (tx, outbox) => {
        for (const message of await tx.messages.queuedWorkerInput(taskId)) {
          if (handle.send(await ownerInputText(message, this.deps.attachments)) === false) {
            this.afterExit.add(taskId);
            break;
          }
          await this.deps.messages.replace(tx, outbox, {
            ...message,
            body: { ...message.body, delivery: 'delivered' },
          });
        }
      });
    });
  }

  async stopTaskRuns(taskId: string): Promise<void> {
    await this.exclusive(async () => {
      const at = this.positionOf(taskId);
      if (at >= 0) this.workerQueue.splice(at, 1);
      this.afterExit.delete(taskId);
      this.forgetRateLimit(taskId);
    });
    // Outside the exclusive section: stopping ends in the run's exit handling, which uses it.
    await this.deps.liveRuns.workerOf(taskId)?.handle?.stop();
  }

  /** Queued, or waiting for the subscription window to reset before it continues. */
  async isQueued(taskId: string): Promise<boolean> {
    return this.positionOf(taskId) >= 0 || this.deferred.has(taskId);
  }

  async queueSnapshot(): Promise<readonly QueuedWorkerRun[]> {
    return [...this.workerQueue];
  }

  private positionOf(taskId: string): number {
    return this.workerQueue.findIndex((entry) => entry.taskId === taskId);
  }

  private async runEnded(run: LiveRun): Promise<void> {
    // ADR-0014: whatever the run's outcome, its dev server stops with it (AC-13).
    if (run.taskId !== null) {
      await this.deps.devServers.stop(run.taskId).catch((error: unknown) => {
        this.notifiers.logger.error('could not stop the dev server of a finished run', {
          runId: run.runId,
          taskId: run.taskId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    await this.exclusive(async () => {
      // Messages that arrived during a dispatcher turn wait for the next one.
      if (run.role === 'dispatcher') this.dispatcherPending.add(run.threadId);
      await this.fill();
      if (run.role === 'worker' && run.taskId !== null) {
        if (this.afterExit.delete(run.taskId)) {
          await this.enqueueWorker(run.taskId, 'resume', true);
          return;
        }
        await this.autoContinue(run.runId, run.taskId).catch((error: unknown) => {
          this.notifiers.logger.error('could not auto-continue a task', {
            taskId: run.taskId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    });
  }

  /**
   * A worker that ended its run at a working stage, waiting on nobody, leaves the task with no
   * live run and nothing to start the next one (the CLI caps a run by turns or budget). So the
   * next run is queued here, up to `limits.autoContinueRuns` in a row. A stop, a held
   * task, a waiting stage, an unread owner message or an open permission all mean someone else
   * decides. Goes through the normal queue, so the slot, daily budget and task timeout apply.
   */
  private async autoContinue(runId: string, taskId: string): Promise<void> {
    const cap = this.deps.config.current().limits.autoContinueRuns;
    if (cap <= 0) return;
    // Someone else already started or queued the next run (an owner message during the dev-server stop).
    if (this.positionOf(taskId) >= 0 || this.deps.liveRuns.workerOf(taskId)) return;
    let rateLimited = false;
    const task = await this.deps.uow.run(async (tx) => {
      const run = await tx.runs.get(runId);
      const found = await tx.tasks.get(taskId);
      if (run === null || found === null || found.held) return null;
      rateLimited = run.stopReason === 'rate_limited';
      if (!rateLimited) this.forgetRateLimit(taskId);
      if (!rateLimited && !continuable(run.status, run.stopReason)) return null;
      // A run of one turn did no work: the worker has nothing left to do at this stage (a task
      // parked in a working stage, resumed after a restart). Another run would do the same. A
      // rate-limited run is cut by the subscription, not by the worker, so its turns say nothing.
      if (!rateLimited && run.status !== 'failed' && run.turns <= 1) return null;
      // A crash records no turns; one within a minute of the start (a bad flag, a broken binary)
      // would crash again, so only a run that got going is retried.
      // A run that found its executor's login dead waits in the queue instead, however short.
      if (
        run.status === 'failed' &&
        !this.loginExpired(found.provider) &&
        elapsedMs(run.startedAt, run.finishedAt ?? run.startedAt) < 60_000
      ) {
        return null;
      }
      if (!AUTO_CONTINUE_STAGES.includes(found.stage)) {
        if (!WAITING_OR_WORKING.includes(found.stage)) this.autoContinued.delete(taskId);
        return null;
      }
      if ((await tx.messages.queuedWorkerInput(taskId)).length > 0) return null;
      if ((await tx.permissions.listPending()).some((p) => p.taskId === taskId)) return null;
      return found;
    });
    if (task === null) return;
    if (rateLimited) {
      await this.deferUntilReset(runId, task);
      return;
    }
    const before = this.autoContinued.get(taskId);
    const used = before?.stage === task.stage ? before.count : 0;
    if (used >= cap) {
      await this.postSystem(
        task.threadId,
        taskId,
        `${task.id} stopped at stage ${task.stage} and auto-continue is used up (${used}/${cap}): write to the thread to continue.`,
      );
      return;
    }
    const count = used + 1;
    this.autoContinued.set(taskId, { stage: task.stage, count });
    await this.enqueueWorker(taskId, 'resume', true);
    const queued = this.positionOf(taskId) >= 0;
    await transact(this.tx(), async (tx, outbox) => {
      await this.deps.writer.note(tx, taskId, 'auto_continued', 'system', {
        stage: task.stage,
        count,
        cap,
        runId,
      });
      await this.deps.messages.post(tx, outbox, {
        threadId: task.threadId,
        taskId,
        kind: 'system',
        body: {
          text: queued
            ? `${task.id} will continue in a new run once a worker slot or the daily budget allows: the worker ended its run at stage ${task.stage} without waiting on anyone (auto-continue ${count}/${cap}).`
            : `Continuing ${task.id} in a new run: the worker ended its run at stage ${task.stage} without waiting on anyone (auto-continue ${count}/${cap}).`,
        },
      });
    });
  }

  /**
   * A worker cut by the subscription's rate limit continues by itself shortly after the exhausted
   * window resets (the next `resumeQueued` tick after that moment), up to `RATE_LIMIT_RESUMES` in a
   * row. Owner input, a stop or a run that is not rate limited cancels the wait.
   */
  private async deferUntilReset(runId: string, task: Task): Promise<void> {
    const count = (this.rateLimitStreak.get(task.id) ?? 0) + 1;
    if (count > RATE_LIMIT_RESUMES) {
      this.forgetRateLimit(task.id);
      await this.postSystem(
        task.threadId,
        task.id,
        `${task.id} hit the subscription limit ${count - 1} times in a row: write to the thread to continue.`,
      );
      return;
    }
    const now = this.deps.clock.now();
    const group = quotaGroup(task.provider, this.deps.config.current().agy.model);
    const limits = await this.deps.uow.run((tx) => tx.providerLimits.get(task.provider, group));
    const resets = [limits?.fiveHour, limits?.sevenDay, limits?.thirtyDay]
      .filter(
        (w) => w != null && w.resetsAt > now && (w.utilization >= 1 || w.status === 'rejected'),
      )
      .map((w) => Date.parse(w!.resetsAt));
    const base = resets.length > 0 ? Math.max(...resets) : Date.parse(now) + RATE_LIMIT_FALLBACK_MS;
    const at = new Date(base + RATE_LIMIT_MARGIN_MS).toISOString();
    this.deferred.set(task.id, at);
    this.rateLimitStreak.set(task.id, count);
    const time = new Date(at).toISOString().slice(11, 16);
    await transact(this.tx(), async (tx, outbox) => {
      await this.deps.writer.note(tx, task.id, 'auto_continued', 'system', {
        stage: task.stage,
        runId,
        rateLimited: true,
        at,
        count,
      });
      await this.deps.messages.post(tx, outbox, {
        threadId: task.threadId,
        taskId: task.id,
        kind: 'system',
        body: {
          text: `${task.id} hit the subscription limit at stage ${task.stage}; it continues by itself after the limit resets, at ${time} UTC (${count}/${RATE_LIMIT_RESUMES}). Writing to the thread starts it sooner.`,
        },
      });
    });
  }

  private forgetRateLimit(taskId: string): void {
    this.deferred.delete(taskId);
    this.rateLimitStreak.delete(taskId);
  }

  /** Queue every rate-limited task whose window has reset. Runs under the lock. */
  private async releaseDeferred(): Promise<void> {
    const now = this.deps.clock.now();
    for (const [taskId, at] of [...this.deferred]) {
      if (at > now) continue;
      // The streak stays, so a limit that comes back at once is not resumed forever.
      this.deferred.delete(taskId);
      const task = await this.deps.uow.run((tx) => tx.tasks.get(taskId));
      if (task === null || task.held || !AUTO_CONTINUE_STAGES.includes(task.stage)) {
        this.forgetRateLimit(taskId);
        continue;
      }
      if (this.deps.liveRuns.workerOf(taskId)) continue;
      await this.enqueueWorker(taskId, 'resume', true);
    }
  }

  private async fill(): Promise<FillResult> {
    const { liveRuns, config } = this.deps;
    for (const provider of ProviderNameSchema.options) this.loginExpired(provider);
    const dispatchers = await this.startDispatchers();
    if (dispatchers !== 'idle') return dispatchers;
    while (liveRuns.workerCount() < config.current().limits.maxConcurrentWorkers) {
      const next = await this.nextStartable();
      if (next === null) break;
      if (!(await this.budgetLeft())) return 'budget_reached';
      this.workerQueue.splice(this.positionOf(next.id), 1);
      await this.attempt(next.threadId, next.id, () =>
        this.startRun.worker(next.id, (run) => this.runEnded(run)),
      );
    }
    // A worker that could not start hands its queued messages to the dispatcher; start that turn now.
    return this.startDispatchers();
  }

  private async startDispatchers(): Promise<FillResult> {
    for (const threadId of [...this.dispatcherPending]) {
      if (this.deps.liveRuns.dispatcherOf(threadId) !== undefined) continue;
      if (this.loginExpired('claude')) break;
      if (!(await this.budgetLeft())) return 'budget_reached';
      this.dispatcherPending.delete(threadId);
      await this.attempt(threadId, null, () =>
        this.startRun.dispatcher(threadId, (run) => this.runEnded(run)),
      );
    }
    return 'idle';
  }

  /**
   * The first queued task that may start. A held task, or one whose executor's login has expired,
   * keeps its place and is skipped, so nothing it was waiting for is lost and `resumeQueued` starts
   * it later. A task that no longer exists leaves the queue.
   */
  private async nextStartable(): Promise<Task | null> {
    for (const entry of [...this.workerQueue]) {
      const task = await this.deps.uow.run((tx) => tx.tasks.get(entry.taskId));
      if (task === null) {
        this.workerQueue.splice(this.positionOf(entry.taskId), 1);
        continue;
      }
      if (!task.held && !this.loginExpired(task.provider)) return task;
    }
    return null;
  }

  private async attempt(
    threadId: string,
    taskId: string | null,
    start: () => Promise<boolean>,
  ): Promise<void> {
    try {
      await start();
      if (taskId !== null) this.startErrorSaid.delete(taskId);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.deps.notifiers.logger.error('could not start run', { threadId, taskId, error: reason });
      if (taskId !== null && error instanceof NonRetryableStartError) {
        await this.failTaskStart(taskId, error);
        return;
      }
      // A transient error is told once per distinct text, so a retry loop cannot flood the thread.
      const key = taskId ?? threadId;
      if (this.startErrorSaid.get(key) === reason) return;
      this.startErrorSaid.set(key, reason);
      await this.postSystem(threadId, taskId, `Could not start the run: ${reason}`);
    }
  }

  /**
   * A start no retry can fix (repository, clone, credential): the task stops here as `Failed`
   * with the cause, which the owner's `Retry` leaves again. One message says what to fix, and
   * what the owner wrote to the worker meanwhile goes to the dispatcher, since this worker
   * cannot read it (DSP-10).
   */
  private async failTaskStart(taskId: string, error: NonRetryableStartError): Promise<void> {
    this.startErrorSaid.delete(taskId);
    let reroute = false;
    try {
      await transact(this.tx(), async (tx, outbox) => {
        const task = await tx.tasks.get(taskId);
        if (task === null) return;
        const text = `Could not start the run: ${error.message}. Fix: ${error.fix}, then press Retry.`;
        if (!canTransition(task, 'Failed')) {
          await this.deps.messages.post(tx, outbox, {
            threadId: task.threadId,
            taskId,
            kind: 'system',
            body: { text },
          });
          return;
        }
        await this.deps.writer.move(tx, outbox, task, 'Failed', {
          cause: 'start_failed',
          reason: error.message,
        });
        await this.deps.messages.post(tx, outbox, {
          threadId: task.threadId,
          taskId,
          kind: 'system',
          body: { text },
        });
        const waiting = await tx.messages.queuedWorkerInput(taskId);
        for (const message of waiting) {
          await this.deps.messages.replace(tx, outbox, { ...message, taskId: null });
        }
        if (waiting.length > 0) {
          await this.deps.messages.post(tx, outbox, {
            threadId: task.threadId,
            taskId: null,
            kind: 'system',
            body: { text: "The worker can't start, so your message went to Jarvis." },
          });
          reroute = true;
        }
      });
    } catch (failure) {
      this.deps.notifiers.logger.error('could not fail a task whose run cannot start', {
        taskId,
        error: failure instanceof Error ? failure.message : String(failure),
      });
      return;
    }
    if (reroute) {
      const threadId = await this.threadOf(taskId);
      if (threadId !== null) this.dispatcherPending.add(threadId);
    }
  }

  private async budgetLeft(): Promise<boolean> {
    const { uow, clock, config } = this.deps;
    const spent = await uow.run(async (tx) =>
      tx.runs.tokensSince(await usageWindowStart(tx, clock.now())),
    );
    return canStartRun(spent, config.current().limits).ok;
  }

  private loginExpired(provider: ProviderName): boolean {
    const expired =
      provider === 'claude'
        ? this.deps.connections.last('claude')?.loginExpired === true
        : this.deps.executorLoginExpired?.(provider) === true;
    // A recurrence of the expiry later the same day must tell the threads again.
    if (!expired) {
      for (const key of [...this.loginNoticeDay.keys()]) {
        if (key.startsWith(`${provider}:`)) this.loginNoticeDay.delete(key);
      }
    }
    return expired;
  }

  /** Once per day, thread and provider, like the budget notice. */
  private async noticeLoginExpired(
    provider: ProviderName,
    threadId: string,
    taskId: string | null,
  ): Promise<void> {
    const day = startOfLocalDay(this.deps.clock.now());
    const key = `${provider}:${threadId}`;
    if (this.loginNoticeDay.get(key) === day) return;
    this.loginNoticeDay.set(key, day);
    await this.postSystem(
      threadId,
      taskId,
      `The ${provider} login has expired. Nothing new starts on ${provider}; queued work resumes once you log in again (${LOGIN_HINT[provider]}).`,
    );
  }

  /** LIM-04: once per day and thread, so a busy queue does not flood the chat. */
  private async noticeBudgetReached(threadId: string, taskId: string | null): Promise<void> {
    const day = startOfLocalDay(this.deps.clock.now());
    if (this.budgetNoticeDay.get(threadId) === day) return;
    this.budgetNoticeDay.set(threadId, day);
    const budget = this.deps.config.current().limits.dailyBudgetTokens.toLocaleString('en-US');
    await this.postSystem(
      threadId,
      taskId,
      `Daily budget of ${budget} tokens is used up. Nothing new starts; queued work resumes tomorrow or when the budget is raised.`,
    );
  }

  private async threadOf(taskId: string): Promise<string | null> {
    const task = await this.deps.uow.run((tx) => tx.tasks.get(taskId));
    return task?.threadId ?? null;
  }

  private async postSystem(threadId: string, taskId: string | null, text: string): Promise<void> {
    const body: BodyOf<'system'> = { text };
    try {
      await transact(this.tx(), (tx, outbox) =>
        this.deps.messages.post(tx, outbox, { threadId, taskId, kind: 'system', body }),
      );
    } catch (error) {
      this.deps.notifiers.logger.error('could not post a system message', {
        threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private tx(): { uow: StartRunDeps['uow']; notifiers: Notifiers } {
    return { uow: this.deps.uow, notifiers: this.notifiers };
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
