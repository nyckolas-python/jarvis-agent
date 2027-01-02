export interface Worktree {
  readonly branch: string;
  readonly path: string;
  /** What the `create*` call that returned this made itself; absent when it only reused what existed. */
  readonly created?: { readonly worktree: boolean; readonly branch: boolean };
}

/** What the sweep needs to know before it may remove a task's worktree (FR4, FR5, FR7). */
export type WorktreeInspection =
  | {
      readonly kind: 'git';
      readonly path: string;
      /** The commit the worktree stands on. */
      readonly head: string;
      /** Changed, staged, deleted or untracked paths, without `.jarvis/` and without ignored files. */
      readonly changes: readonly string[];
      /** HEAD is on a branch of the remote, as fetched (with prune) just now. */
      readonly onRemoteBranch: boolean;
      /** The fetch failed: `onRemoteBranch` says nothing. */
      readonly remoteError: string | null;
    }
  | {
      /** A research task without a repo: a plain directory. */
      readonly kind: 'dir';
      readonly path: string;
      /** Entries of the directory, without `.jarvis`. */
      readonly entries: readonly string[];
    };

export interface BranchRequest {
  readonly name: string;
  /** A new task: a name taken locally or on the remote gets `-2`, `-3`, …; else it is used as is. */
  readonly fresh?: boolean;
}

export interface WorktreeManager {
  /**
   * Idempotent: a second call for the same task returns the existing worktree. A call that fails
   * part-way removes what it made itself. Never deletes anything on the remote (SEC-02, DSP-06).
   * `targetRepo` (ADR-0012) creates the worktree against that repo (cloned on demand) instead of the
   * configured default; null/absent keeps today's behaviour.
   */
  create(
    taskId: string,
    targetRepo?: { owner: string; name: string } | null,
    branch?: BranchRequest,
  ): Promise<Worktree>;
  /**
   * Renames the task's branch `from` to the next name free locally, and returns it. Used when
   * somebody else's branch took the name on the remote before the first push.
   */
  renameBranch(taskId: string, from: string): Promise<string>;
  /**
   * ADR-0018: a worktree standing on an existing pull request's head, for a `ui_check` task. The
   * local branch is `jarvis-check/<taskId>` — never a task branch name, so no push
   * can ever match a branch holding someone else's commits. Idempotent.
   */
  createForPullRequest(
    taskId: string,
    targetRepo: { owner: string; name: string } | null,
    prNumber: number,
  ): Promise<Worktree>;
  /**
   * docs/specs/research-tasks.md: where a `research` worker stands. With a repo, a detached worktree
   * on the repo's base branch — no branch is created, so nothing
   * the worker could commit has a name to be pushed under. Without one, an empty directory that is
   * no repository at all. `branch` is the base branch name, or `''` without a repo. Idempotent.
   */
  createForResearch(
    taskId: string,
    targetRepo: { owner: string; name: string } | null,
  ): Promise<Worktree>;
  /**
   * ADR-0021: does `relativePath` name a file inside the worktree at `worktreePath`? A path that
   * climbs out of the worktree is never a file of it.
   */
  hasFile(worktreePath: string, relativePath: string): Promise<boolean>;
  /** Undo a `create*` whose task never came to be: removes only what `worktree.created` says, locally. */
  discard(worktree: Worktree): Promise<void>;
  /** The state of a task's worktree, or null when it has none. Fetches the remote; never throws for it. */
  inspect(
    taskId: string,
    targetRepo: { owner: string; name: string } | null,
    /** As in `BranchPublisher.status`. */
    options?: { readonly sandboxed?: boolean },
  ): Promise<WorktreeInspection | null>;
  /** Removes a task's worktree directory and its git entry. Keeps the local branch; touches no remote. */
  remove(taskId: string): Promise<void>;
}
