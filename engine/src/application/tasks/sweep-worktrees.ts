import { DEFAULT_PROVIDER, type Task } from '../../domain/index.js';
import type { Clock } from '../ports/clock.js';
import type { CodeHost } from '../ports/code-host.js';
import type { WorktreeManager } from '../ports/worktree-manager.js';
import { transact, type TransactionDeps } from '../transaction.js';

/** T-40: how long a `Done` or `Cancelled` task keeps its worktree after it ended. Approved with the spec. */
export const WORKTREE_RETENTION_DAYS = 7;

const SWEPT_STAGES: readonly Task['stage'][] = ['Done', 'Cancelled'];

/**
 * T-40: removes the worktree of a task that ended `Done` or `Cancelled` over a week ago, but only when
 * nothing in it exists nowhere else — no uncommitted change, and its commit on a remote branch or the
 * head of the task's merged pull request. Whatever stays is logged and tried again on the next pass.
 * `Failed` tasks keep theirs: they can be resumed, and their code may exist nowhere else.
 */
export class SweepWorktrees {
  constructor(
    private readonly deps: TransactionDeps & {
      readonly clock: Clock;
      readonly worktrees: WorktreeManager;
      readonly codeHost: Pick<CodeHost, 'snapshot'>;
    },
  ) {}

  async execute(): Promise<{ readonly removed: number }> {
    const cutoff = new Date(
      Date.parse(this.deps.clock.now()) - WORKTREE_RETENTION_DAYS * 24 * 3600_000,
    ).toISOString();
    const now = this.deps.clock.now();
    const due = await transact(this.deps, async (tx) => {
      const found: Task[] = [];
      for (const task of await tx.tasks.listAll()) {
        if (!SWEPT_STAGES.includes(task.stage) || task.updatedAt >= cutoff) continue;
        // A `Done` research task still takes follow-ups, and their runs leave `updatedAt` alone:
        // the 7 days count from the last run too, and a running one counts as now.
        const runs = await tx.runs.listByTask(task.id);
        if (runs.some((run) => (run.finishedAt ?? now) >= cutoff)) continue;
        found.push(task);
      }
      return found;
    });
    let removed = 0;
    for (const task of due) {
      try {
        if (await this.sweep(task)) removed += 1;
      } catch (error) {
        this.keep(task, null, error instanceof Error ? error.message : String(error));
      }
    }
    return { removed };
  }

  /** True when the worktree was removed. */
  private async sweep(task: Task): Promise<boolean> {
    const found = await this.deps.worktrees.inspect(task.id, task.targetRepo, {
      sandboxed: task.provider !== DEFAULT_PROVIDER,
    });
    if (found === null) return false;
    if (found.kind === 'dir') {
      if (found.entries.length > 0) {
        return this.keep(task, found.path, `holds files: ${found.entries.slice(0, 5).join(', ')}`);
      }
    } else if (found.changes.length > 0) {
      return this.keep(
        task,
        found.path,
        `uncommitted changes: ${found.changes.slice(0, 5).join(', ')}`,
      );
    } else if (!found.onRemoteBranch) {
      let merged: boolean;
      try {
        merged = await this.mergedAt(task, found.head);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return this.keep(task, found.path, `the code host could not be asked: ${message}`);
      }
      if (!merged) {
        return this.keep(
          task,
          found.path,
          found.remoteError === null
            ? `commit ${found.head} is on no remote branch and no merged pull request`
            : `the remote could not be fetched: ${found.remoteError}`,
        );
      }
    }
    await this.deps.worktrees.remove(task.id);
    this.deps.notifiers.logger.info('removed the worktree of an ended task', {
      event: 'worktree_removed',
      taskId: task.id,
      path: found.path,
    });
    return true;
  }

  /** Is `head` the head of the task's pull request, and is that merged? */
  private async mergedAt(task: Task, head: string): Promise<boolean> {
    if (task.pr === null) return false;
    const pr = await this.deps.codeHost.snapshot(task.pr.number, task.targetRepo ?? undefined);
    return pr.state === 'merged' && pr.headSha === head;
  }

  private keep(task: Task, path: string | null, reason: string): false {
    this.deps.notifiers.logger.warn('kept the worktree of an ended task', {
      taskId: task.id,
      path,
      reason,
    });
    return false;
  }
}
