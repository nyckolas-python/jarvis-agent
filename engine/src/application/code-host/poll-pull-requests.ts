import { reviewersFor } from './reviewers-for.js';
import { diffPullRequest, type PullRequestSnapshot, type Task } from '../../domain/index.js';
import type { BodyOf } from '../conversation/message-bodies.js';
import type { ThreadMessages } from '../conversation/thread-messages.js';
import type { Clock } from '../ports/clock.js';
import type { CodeHost, RepoTarget } from '../ports/code-host.js';
import type { ConfigProvider } from '../ports/config-provider.js';
import type { Watch } from '../ports/watch-repository.js';
import { transact, type TransactionDeps } from '../transaction.js';
import type { HandleCodeHostChange } from './handle-code-host-change.js';
import { buildSummary } from './watch-summary.js';

interface Rerun {
  readonly taskId: string;
  readonly prNumber: number;
  readonly headSha: string;
  /** The repo the PR lives in (ADR-0012); null means the default repo. */
  readonly repo: RepoTarget | null;
}

const NOTHING = { rerun: null, changes: 0 } as const;

/** Stages in which a task has a PR and waits, on the PR itself or on someone who was asked about it. */
const WATCHED: readonly Task['stage'][] = ['PR Open', 'Fixing', 'Blocked'];

/**
 * One watcher tick (CI-01, CI-02, CI-07, CI-09), called by the timer every `watch.pollSeconds`.
 * For each open PR: read the snapshot, diff it against what was processed, and handle the changes
 * together with the new state in one transaction. A poll that finds nothing changes no task,
 * writes no message and starts no run. One PR failing does not stop the others.
 */
export class PollPullRequests {
  constructor(
    private readonly deps: TransactionDeps & {
      readonly clock: Clock;
      readonly config: ConfigProvider;
      readonly codeHost: CodeHost;
      readonly handler: HandleCodeHostChange;
      readonly messages: ThreadMessages;
    },
  ) {}

  async execute(): Promise<void> {
    const { uow, notifiers } = this.deps;
    const watches = await uow.run((tx) => tx.watches.listActive());
    if (watches.length === 0) return;
    for (const watch of watches) {
      try {
        await this.pollOne(watch);
      } catch (error) {
        notifiers.logger.error('watcher failed for a PR', {
          taskId: watch.taskId,
          prNumber: watch.prNumber,
          ...describe(error),
        });
      }
    }
  }

  private async pollOne(watch: Watch): Promise<void> {
    const { uow, codeHost } = this.deps;
    // Only a task waiting on its PR is judged. While the worker fixes (Fixing) the state stays as it
    // was, so what happened on the new head is still new when the task is back in PR Open. A task left
    // in Fixing or Blocked with no live run is read too, but only to notice that its wait is over.
    const task = await uow.run(async (tx) => {
      const found = await tx.tasks.get(watch.taskId);
      if (found === null || !WATCHED.includes(found.stage)) return null;
      return found.stage === 'PR Open' || (await this.deps.handler.isParked(tx, found))
        ? found
        : null;
    });
    if (task === null) return;

    // ADR-0012: the PR lives in the task's target repo, which is not always the default one. Asking
    // the default repo for the same number would read a different PR, or none at all.
    const repo = task.targetRepo;
    // Jarvis posts under a different account on each host (ADR-0036).
    const botLogin = await codeHost.botLogin(repo ?? undefined);
    const snapshot = await codeHost.snapshot(watch.prNumber, repo ?? undefined);
    const { rerun, changes } = await this.apply(watch, snapshot, botLogin);
    // A quiet tick (the usual one) writes nothing: one line per PR that actually changed.
    if (changes > 0) {
      this.deps.notifiers.logger.info(
        `watcher found ${changes} change(s) on PR #${watch.prNumber}`,
        {
          event: 'watch.polled',
          taskId: watch.taskId,
        },
      );
    }
    if (rerun !== null) await this.rerun(rerun);
  }

  private apply(
    watch: Watch,
    snapshot: PullRequestSnapshot,
    botLogin: string,
  ): Promise<{ readonly rerun: Rerun | null; readonly changes: number }> {
    const { clock, config, handler } = this.deps;
    return transact(this.deps, async (tx, outbox) => {
      // Read again inside the transaction: the task may have moved while the snapshot was fetched.
      const current = await tx.watches.get(watch.taskId);
      let task = await tx.tasks.get(watch.taskId);
      if (current === null || task === null || task.pr === null) return NOTHING;
      if (current.prNumber !== watch.prNumber) return NOTHING;
      const ended = snapshot.state === 'merged' || snapshot.state === 'closed';
      if (task.stage !== 'PR Open') {
        if (!(await handler.isParked(tx, task))) return NOTHING;
        if (!ended && !(await handler.waitIsOver(tx, task, snapshot))) return NOTHING;
        task = await handler.returnToPrOpen(tx, outbox, task, ended ? 'pr_ended' : 'ci_passed');
      }
      // A cancelled check on a closed pull request used to read as a CI failure and wake the worker.
      if (snapshot.state === 'merged' || snapshot.state === 'closed') {
        await handler.pullRequestEnded(tx, outbox, task, snapshot.state);
        return NOTHING;
      }

      const context = {
        botLogin,
        reviewers: reviewersFor(config.current().allowlist, task.targetRepo),
      };
      const diff = diffPullRequest(current.state, snapshot, context);
      const { summary, approvedBy } = buildSummary({
        previous: current.summary,
        snapshot,
        diff,
        context,
      });
      const handled =
        diff.changes.length === 0 && diff.ignored.length === 0
          ? null
          : await handler.handle(tx, outbox, { task, watch: current, diff, summary, approvedBy });

      await tx.watches.save({
        ...current,
        state: diff.next,
        lastCheckedAt: clock.now(),
        summary,
        ...(handled === null
          ? {}
          : { lastGreen: handled.lastGreen, rerunHeadSha: handled.rerunHeadSha }),
      });
      if (JSON.stringify(summary) !== JSON.stringify(current.summary)) outbox.taskChanged(task);
      return {
        rerun:
          handled?.rerun == null
            ? null
            : { taskId: task.id, repo: task.targetRepo, ...handled.rerun },
        changes: diff.changes.length,
      };
    });
  }

  /**
   * Runs after the commit, because the host call cannot be rolled back. If it fails, the red result
   * is handled as a real failure: the stored check state is cleared so the next tick reports it again,
   * and a head is only ever re-run once.
   */
  private async rerun(rerun: Rerun): Promise<void> {
    const { codeHost, notifiers, messages } = this.deps;
    try {
      await codeHost.rerunFailedChecks(rerun.prNumber, rerun.headSha, rerun.repo ?? undefined);
    } catch (error) {
      notifiers.logger.error('could not re-run failed checks', { ...rerun, ...describe(error) });
      await transact(this.deps, async (tx, outbox) => {
        const watch = await tx.watches.get(rerun.taskId);
        const task = await tx.tasks.get(rerun.taskId);
        if (watch?.state?.headSha !== rerun.headSha || task === null) return;
        await tx.watches.save({ ...watch, state: { ...watch.state, checks: [] } });
        const body: BodyOf<'system'> = {
          text: 'Could not re-run the checks — treating the failure as real.',
        };
        await messages.post(tx, outbox, {
          threadId: task.threadId,
          taskId: task.id,
          kind: 'system',
          body,
        });
      });
    }
  }
}

function describe(error: unknown): { error: string } {
  return { error: error instanceof Error ? error.message : String(error) };
}
