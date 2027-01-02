import type { TokenUsage } from '@jarvis/shared';
import {
  finishRun,
  ownModelUsage,
  DEFAULT_PROVIDER,
  mergeSubscriptionLimits,
  type Run,
  type RunOutcome,
  type SubscriptionLimits,
} from '../../domain/index.js';
import type { ThreadMessages } from '../conversation/thread-messages.js';
import type { BodyOf } from '../conversation/message-bodies.js';
import type { Clock } from '../ports/clock.js';
import type { RunEventBody, RunListener } from '../ports/agent-runner.js';
import type { UnitOfWork } from '../ports/unit-of-work.js';
import { transact, type Notifiers } from '../transaction.js';
import type { LiveRun, LiveRuns } from './live-runs.js';
import type { RunEventLog } from './run-event-log.js';
import type { RunRegistry } from './run-registry.js';

export interface RunSinkDeps {
  readonly uow: UnitOfWork;
  readonly notifiers: Notifiers;
  readonly clock: Clock;
  readonly messages: ThreadMessages;
  readonly eventLog: RunEventLog;
  readonly registry: RunRegistry;
  readonly liveRuns: LiveRuns;
  /** The run is over and its slot is free. */
  readonly onEnded: (run: LiveRun) => Promise<void>;
}

/**
 * Receives what one `claude` process reports and turns it into stored events, the session id and
 * the finished run. A failure here is logged and never reaches the runner; calls are handled in
 * the order they arrive even if the adapter does not wait for them.
 */
export class RunSink implements RunListener {
  private tail: Promise<void> = Promise.resolve();
  /** The last usage seen per assistant message id; the CLI repeats it on every line of one message. */
  private readonly messageUsage = new Map<string, TokenUsage>();

  constructor(
    private readonly deps: RunSinkDeps,
    private readonly live: LiveRun,
    private readonly sessionId: string,
  ) {}

  event(body: RunEventBody): Promise<void> {
    return this.enqueue('event', async () => {
      await this.deps.eventLog.append(this.live.runId, body);
    });
  }

  session(providerSessionId: string): Promise<void> {
    return this.enqueue('session', () =>
      this.deps.uow.run(async (tx) => {
        const session = await tx.sessions.get(this.sessionId);
        if (session !== null) await tx.sessions.save({ ...session, providerSessionId });
      }),
    );
  }

  /**
   * Keeps a running total on the run row, so a run that ends without a `result` line (killed, failed,
   * interrupted by an engine restart) still records what it used. A `result` line replaces it.
   */
  usage(messageId: string, usage: TokenUsage): Promise<void> {
    return this.enqueue('usage', () => {
      this.messageUsage.set(messageId, usage);
      const total = sumUsage([...this.messageUsage.values()]);
      return this.deps.uow.run(async (tx) => {
        const run = await tx.runs.get(this.live.runId);
        if (run !== null && run.status === 'running') await tx.runs.save({ ...run, usage: total });
      });
    });
  }

  subscriptionLimits(limits: SubscriptionLimits): Promise<void> {
    return this.enqueue('subscription limits', () =>
      this.deps.uow.run(async (tx) => {
        const session = await tx.sessions.get(this.live.sessionId);
        const provider = session?.provider ?? DEFAULT_PROVIDER;
        const stored =
          limits.fiveHour === null || limits.sevenDay === null
            ? await tx.providerLimits.get(provider, limits.group)
            : null;
        await tx.providerLimits.save(provider, mergeSubscriptionLimits(stored, limits));
      }),
    );
  }

  exit(outcome: RunOutcome): Promise<void> {
    return this.enqueue('exit', () => this.finish(outcome));
  }

  private enqueue(what: string, work: () => Promise<void>): Promise<void> {
    const next = this.tail.then(work).catch((error: unknown) => {
      this.deps.notifiers.logger.error(`run ${what} handling failed`, {
        runId: this.live.runId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    this.tail = next;
    return next;
  }

  private async finish(outcome: RunOutcome): Promise<void> {
    const { uow, clock, registry, liveRuns, onEnded } = this.deps;
    registry.revoke(this.live.token);
    try {
      const finished = await uow.run(async (tx) => {
        const run = await tx.runs.get(this.live.runId);
        if (run === null || run.status !== 'running') return null;
        const finished = finishRun(run, outcome, clock.now());
        // The CLI reports the cost and the per-model usage of the whole session, earlier runs
        // included: a resumed worker that answers in one turn would otherwise be recorded at the
        // session's full price again.
        const earlierRuns = (await tx.runs.listBySession(run.sessionId)).filter(
          (other) => other.id !== run.id,
        );
        const earlierCost = earlierRuns.reduce((sum, other) => sum + other.costUsd, 0);
        const done =
          outcome.type === 'result' && run.provider === DEFAULT_PROVIDER
            ? {
                ...finished,
                costUsd: Math.max(0, finished.costUsd - earlierCost),
                modelUsage: ownModelUsage(
                  finished.modelUsage,
                  earlierRuns.map((other) => other.modelUsage),
                ),
              }
            : finished;
        await tx.runs.save(done);
        return done;
      });
      if (finished !== null) {
        await this.announce(finished);
        await this.postClosingText(finished, outcome);
      }
    } finally {
      liveRuns.remove(this.live.runId);
      await onEnded(this.live);
    }
  }

  /**
   * What a worker says at the end of its turn is an answer to the owner — a summary, or the reply
   * to a question asked in the task's thread. The live view shows it while the run streams and
   * drops it when the run ends, so unless it is posted here the owner sees it flash and vanish.
   * The dispatcher answers through its `reply` tool and is left alone. A run that raised a decision or
   * a question card has already said what the owner must read: its closing text repeats the card and
   * pushes it off a phone screen, so it is dropped.
   */
  private async postClosingText(run: Run, outcome: RunOutcome): Promise<void> {
    if (run.role !== 'worker' || run.status !== 'completed' || outcome.type !== 'result') return;
    const text = outcome.message?.trim() ?? '';
    if (text === '') return;
    await transact(this.deps, async (tx, outbox) => {
      const cards = run.taskId === null ? [] : await tx.messages.openCards(run.taskId);
      if (cards.some((card) => card.kind !== 'permission' && card.at >= run.startedAt)) return;
      await this.deps.messages.post(tx, outbox, {
        threadId: run.threadId,
        taskId: run.taskId,
        kind: 'jarvis',
        body: { text },
      });
    });
  }

  private async announce(run: Run): Promise<void> {
    const { notifiers, messages } = this.deps;
    notifiers.logger.info(`run ${run.id} ${run.status}`, {
      event: 'run.finished',
      runId: run.id,
      sessionId: run.sessionId,
      ...(run.taskId === null ? {} : { taskId: run.taskId }),
      threadId: run.threadId,
      role: run.role,
      costUsd: run.costUsd,
      turns: run.turns,
      ...(run.finishedAt === null
        ? {}
        : { durationMs: Date.parse(run.finishedAt) - Date.parse(run.startedAt) }),
    });
    await notifiers.events.publish({ type: 'run', id: run.id });
    if (run.taskId !== null) await notifiers.events.publish({ type: 'task', id: run.taskId });
    await notifiers.events.publish({ type: 'overview' });
    const text = endNotice(run);
    if (text === null) return;
    // LIM-03: the owner learns why the work stopped instead of finding a silent thread.
    await transact(this.deps, async (tx, outbox) => {
      const body: BodyOf<'system'> = { text };
      await messages.post(tx, outbox, {
        threadId: run.threadId,
        taskId: run.taskId,
        kind: 'system',
        body,
      });
    });
  }
}

function sumUsage(all: readonly TokenUsage[]): TokenUsage {
  return all.reduce<TokenUsage>(
    (sum, u) => ({
      input: sum.input + u.input,
      output: sum.output + u.output,
      cacheRead: sum.cacheRead + u.cacheRead,
      cacheWrite: sum.cacheWrite + u.cacheWrite,
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  );
}

const NOTICE_REASON_CHARS = 600;

/** What the thread is told when a run ended without finishing its work; `null` when it ended well. */
function endNotice(run: Run): string | null {
  if (run.status === 'limit_reached') {
    return `Run stopped at its limit: ${run.error ?? 'limit reached'}.`;
  }
  if (run.status !== 'failed') return null;
  const reason = (run.error ?? 'no reason reported').replace(/\s+/g, ' ').trim();
  const shown =
    reason.length <= NOTICE_REASON_CHARS ? reason : `${reason.slice(0, NOTICE_REASON_CHARS)}…`;
  const who = run.taskId === null ? 'The dispatcher run' : `The worker run of ${run.taskId}`;
  return `${who} failed: ${shown}`;
}
