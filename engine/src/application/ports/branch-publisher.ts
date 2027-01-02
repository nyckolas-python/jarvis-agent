import type { RepoTarget } from './code-host.js';

export interface BranchStatus {
  /** `git status --porcelain` paths, ignored files excepted. */
  readonly dirtyFiles: readonly string[];
  /** Commits on the worktree's HEAD beyond the base branch. */
  readonly commitsAhead: number;
  /** Files changed between the base and HEAD. */
  readonly changedFiles: readonly string[];
}

export type PushResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /** `taken`: a `createOnly` push found the branch already on the remote. */
      readonly reason: 'rejected' | 'unreachable' | 'taken';
      readonly detail: string;
    };

export interface InstructionChange {
  readonly path: string;
  /** `<mode>:<blob>` in the branch, or `deleted`: a permission covers exactly this content. */
  readonly content: string;
}

/**
 * ADR-0022: the engine's own git, run in a task's worktree. The worker never pushes; this does,
 * with the token, an explicit refspec and none of the repository's own config.
 */
export interface BranchPublisher {
  /** HEAD of the task's worktree. */
  headSha(taskId: string): Promise<string>;
  /** `base` is the task repo's base branch; the configured `repo.baseBranch` when left out. */
  status(
    taskId: string,
    base?: string,
    /** `sandboxed`: the executor could write submodule configs, so git must not enter one. */
    options?: { readonly sandboxed?: boolean },
  ): Promise<BranchStatus>;
  /**
   * Pushes exactly `sha` to `refs/heads/<branch>` of `repo`, fast-forward only. With
   * `createOnly` the branch must not exist there yet. Refuses `base` and any name that is not a
   * task branch. Never throws for a refusal or a network error; the `detail` is redacted.
   */
  push(input: {
    readonly taskId: string;
    readonly repo: RepoTarget;
    readonly sha: string;
    readonly branch: string;
    readonly createOnly: boolean;
    readonly base?: string;
  }): Promise<PushResult>;
  /**
   * The file's content at the tip of the remote base branch, fetched now (not the worktree's
   * possibly stale copy). `null` when the file does not exist or the fetch fails; never throws.
   */
  baseFile(input: {
    readonly taskId: string;
    readonly repo: RepoTarget;
    readonly path: string;
    readonly base?: string;
  }): Promise<string | null>;
  /**
   * The instruction files `sha` changes against the base branch as the remote has it now, whatever
   * the local refs say. `null` when the base cannot be fetched or compared; never throws for that.
   */
  instructionChanges(input: {
    readonly taskId: string;
    readonly repo: RepoTarget;
    readonly sha: string;
    readonly base?: string;
  }): Promise<readonly InstructionChange[] | null>;
  /** `git diff <base>...HEAD`: the change as text, for reviewers who cannot run git. */
  diff(taskId: string, base?: string): Promise<string>;
  /** `git merge-base HEAD <base>` in the worktree: read-only, no network. */
  mergeBase(taskId: string, base?: string): Promise<string>;
  /**
   * Checks `sha` out into a fresh directory the engine creates (never the task's worktree, so no
   * file the worker left there can reach it), calls `run` with that directory, and removes it again,
   * even when `run` throws. Hooks and the clone's config are not read.
   */
  withBaseCheckout<T>(taskId: string, sha: string, run: (dir: string) => Promise<T>): Promise<T>;
}
