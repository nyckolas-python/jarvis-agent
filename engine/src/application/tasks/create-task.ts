import { TaskModelSchema, type TaskKind, type TaskModel } from '@jarvis/shared';
import {
  branchName,
  createTask,
  DEFAULT_PROVIDER,
  repoSlug,
  type BranchType,
  type TargetRepo,
} from '../../domain/index.js';
import { transact } from '../transaction.js';
import { ForbiddenError, InvalidInputError, NotFoundError } from '../errors.js';
import type { CodeHost } from '../ports/code-host.js';
import type { ConfigProvider } from '../ports/config-provider.js';
import type { IdGenerator } from '../ports/id-generator.js';
import type { RepoResolver } from '../ports/repo-resolver.js';
import type { Worktree, WorktreeManager } from '../ports/worktree-manager.js';
import type { RunIdentity } from '../run-identity.js';
import type { TaskDeps } from './deps.js';
import { requireDispatcher } from './guards.js';
import {
  parsePullRequestRef,
  pullRequestUrl,
  type RequestedPullRequest,
} from './pull-request-ref.js';

export interface CreateTaskInput {
  readonly title: string;
  readonly description: string;
  /** ADR-0012: the repo to create the task's worktree in, besides the configured default. */
  readonly repo?: string;
  /**
   * ADR-0018: `ui_check` only looks at a pull request that already exists; `build` is the default.
   * `research` investigates read-only and reports; its `repo` is optional (docs/specs/research-tasks.md).
   */
  readonly kind?: TaskKind;
  /** The parts of a `build` task's branch name; see `branchName`. */
  readonly type?: BranchType;
  readonly slug?: string;
  readonly key?: string;
  /** ADR-0018: the pull request a `ui_check` task is about; required for it, refused otherwise. */
  readonly pr?: string;
  /** The model the owner asked the task to run on; the configured `models.worker` otherwise. */
  readonly model?: TaskModel;
}

export interface CreatedTask {
  readonly taskId: string;
  readonly branch: string;
}

/** DSP-01: the dispatcher turns a code request into a task with a worktree, a branch and a status card. */
export class CreateTask {
  constructor(
    private readonly deps: TaskDeps & {
      readonly ids: IdGenerator;
      readonly config: ConfigProvider;
      readonly worktrees: WorktreeManager;
      readonly repos: RepoResolver;
      readonly codeHost: Pick<CodeHost, 'canPush'>;
    },
  ) {}

  async execute(identity: RunIdentity, input: CreateTaskInput): Promise<CreatedTask> {
    requireDispatcher(identity);
    const kind: TaskKind = input.kind ?? 'build';
    const requested = this.requestedPullRequest(kind, input);
    const repoName = requested?.repo ?? input.repo;
    const targetRepo = repoName === undefined ? null : await this.resolve(repoName);
    if (kind === 'ui_check' && targetRepo?.host === 'bitbucket') {
      // ADR-0036: Bitbucket publishes no `pull/N/head` ref to check the pull request out from.
      throw new InvalidInputError(
        'a "ui_check" task does not work with a Bitbucket repository; GitHub pull requests only',
      );
    }
    if (kind === 'build' && targetRepo !== null) await this.requirePushAccess(targetRepo);
    // T-40: the worktree is made inside the transaction; if the task never comes to be, undo it.
    const made: { worktree?: Worktree } = {};
    try {
      return await this.createInTransaction(identity, input, kind, requested, targetRepo, (w) => {
        made.worktree = w;
      });
    } catch (error) {
      if (made.worktree !== undefined) await this.discard(made.worktree);
      throw error;
    }
  }

  /** Best effort: the caller needs the reason the task was refused, not a cleanup error. */
  private async discard(worktree: Worktree): Promise<void> {
    try {
      await this.deps.worktrees.discard(worktree);
    } catch (error) {
      this.deps.notifiers.logger.warn(
        'could not remove the worktree of a task that was not created',
        {
          path: worktree.path,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }

  private createInTransaction(
    identity: RunIdentity,
    input: CreateTaskInput,
    kind: TaskKind,
    requested: RequestedPullRequest | null,
    targetRepo: TargetRepo | null,
    onWorktree: (worktree: Worktree) => void,
  ): Promise<CreatedTask> {
    return transact(this.deps, async (tx, outbox) => {
      const thread = await tx.threads.lock(identity.threadId);
      if (thread === null) throw new NotFoundError('thread', identity.threadId);
      if ((await tx.tasks.activeForThread(thread.id)) !== null) {
        throw new ForbiddenError(`thread ${thread.id} already has an active task`);
      }
      // The thread's title is the first owner message, truncated; once a task gives the thread a
      // real name, rename it so it is findable in the thread list instead of staying generic forever.
      if (thread.title !== input.title) {
        await tx.threads.save({ ...thread, title: input.title, updatedAt: this.deps.clock.now() });
      }

      const id = await tx.tasks.nextId();
      const pr =
        requested === null
          ? null
          : {
              number: requested.number,
              url: requested.url ?? pullRequestUrl(targetRepo!, requested.number),
            };
      const worktree =
        kind === 'research'
          ? await this.deps.worktrees.createForResearch(id, targetRepo)
          : pr === null
            ? await this.deps.worktrees.create(id, targetRepo, {
                name: this.branchFor(id, input),
                fresh: true,
              })
            : await this.checkoutPullRequest(id, targetRepo, pr.number);
      onWorktree(worktree);
      const task = createTask({
        id,
        threadId: thread.id,
        title: input.title,
        branch: worktree.branch,
        at: this.deps.clock.now(),
        targetRepo,
        kind,
        pr,
        model: input.model ?? this.defaultModel(),
        // A UI check needs the browser, which only the default executor has.
        provider:
          input.kind === 'ui_check' ? DEFAULT_PROVIDER : (thread.provider ?? DEFAULT_PROVIDER),
      });
      await this.deps.writer.update(tx, outbox, task, 'task_created', 'agent', {
        title: input.title,
        description: input.description,
        branch: worktree.branch,
        kind,
        ...(pr === null ? {} : { pr: pr.number, prUrl: pr.url }),
        ...(input.model === undefined ? {} : { model: input.model }),
      });
      outbox.requestWorkerRun(id, 'start');
      return { taskId: id, branch: worktree.branch };
    });
  }

  private branchFor(taskId: string, input: CreateTaskInput): string {
    const named = branchName({
      taskId,
      text: `${input.title}\n${input.description}`,
      ...(input.type === undefined ? {} : { type: input.type }),
      ...(input.slug === undefined ? {} : { slug: input.slug }),
      ...(input.key === undefined ? {} : { key: input.key }),
    });
    if (!named.ok) throw new InvalidInputError(named.reason);
    return named.branch;
  }

  /**
   * The task keeps the model it started on, so the thread can show it and a later change of
   * `models.worker` does not move a task that is under way. A configured value that is not one of
   * the aliases (a full model id) cannot be pinned; such a task stays on the configured default.
   */
  private defaultModel(): TaskModel | null {
    const parsed = TaskModelSchema.safeParse(this.deps.config.current().models.worker);
    return parsed.success ? parsed.data : null;
  }

  /**
   * ADR-0018: `pr` belongs to a `ui_check` task and only to one. A bare number is refused unless
   * `repo` names the repository, because a number alone would resolve to whatever PR the default
   * repo happens to have under it.
   */
  private requestedPullRequest(
    kind: TaskKind,
    input: CreateTaskInput,
  ): RequestedPullRequest | null {
    if (kind === 'research') {
      if (input.pr !== undefined) {
        throw new InvalidInputError(
          '`pr` needs kind "ui_check": a research task takes a pull request as context in its description',
        );
      }
      return null;
    }
    if (kind === 'build') {
      if (input.pr !== undefined) {
        throw new InvalidInputError('`pr` needs kind "ui_check": a build task earns its own PR');
      }
      return null;
    }
    if (input.pr === undefined) {
      throw new InvalidInputError(
        'a "ui_check" task needs `pr`: the pull request to check, as a URL or "owner/name#41"',
      );
    }
    const requested = parsePullRequestRef(input.pr);
    if (requested.repo === null && input.repo === undefined) {
      throw new InvalidInputError(
        `pull request ${requested.number} does not say which repo it is in: pass a PR URL, "owner/name#${requested.number}", or \`repo\``,
      );
    }
    return requested;
  }

  /** A failed fetch here means the head is gone (deleted fork, private repo): say so as input. */
  private async checkoutPullRequest(
    taskId: string,
    targetRepo: TargetRepo | null,
    prNumber: number,
  ): Promise<Worktree> {
    try {
      return await this.deps.worktrees.createForPullRequest(taskId, targetRepo, prNumber);
    } catch (error) {
      throw new InvalidInputError(
        `cannot check out pull request ${prNumber}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Without it a build task does all its work and fails at the very end, in `open_pr` (T-27). */
  private async requirePushAccess(repo: TargetRepo): Promise<void> {
    // No answer is no reason to refuse: the push itself will tell.
    const allowed = await this.deps.codeHost.canPush(repo).catch(() => true);
    if (allowed) return;
    throw new InvalidInputError(
      `Jarvis may not push to ${repoSlug(repo)}, so it could not open a pull request there. ` +
        "The owner has to give Jarvis's token for that host write access to the repository (or check that it still exists), then ask again.",
    );
  }

  private async resolve(repo: string): Promise<TargetRepo> {
    try {
      return await this.deps.repos.resolve(repo);
    } catch (error) {
      throw new InvalidInputError(
        error instanceof Error ? error.message : `"${repo}" is not an allowed repo`,
      );
    }
  }
}
