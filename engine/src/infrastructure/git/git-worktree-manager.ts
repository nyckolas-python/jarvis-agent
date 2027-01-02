import { repoSlug, type TargetRepo } from '../../domain/index.js';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { NonRetryableStartError } from '../../application/errors.js';
import type {
  BranchRequest,
  Worktree,
  WorktreeInspection,
  WorktreeManager,
} from '../../application/ports/worktree-manager.js';
import type { AllowedRepoResolver } from './allowed-repo-resolver.js';
import { RepoNotAllowedError } from './allowed-repo-resolver.js';
import { cloneOnDemand, type CloneOnDemandOptions } from './clone-on-demand.js';
import { GitError, runGit } from './run-git.js';
import type { RepoRef } from '../github/remote.js';
import { gitlinksOf, LIST_INDEX, populated } from './submodules.js';

export interface GitWorktreeManagerOptions {
  readonly repoPath: string;
  readonly remote: string;
  readonly baseBranch: string;
  /** A targeted repo's own base (`repos.baseBranches`), read at each use; else `baseBranch`. */
  readonly baseBranchFor?: (target: TargetRepo) => string;
  readonly worktreesDir: string;
  /** ADR-0012: resolves and clones a task's target repo when `create` is given one. */
  readonly targetRepos?: {
    readonly resolver: AllowedRepoResolver;
    readonly reposRoot: string;
    readonly token: string;
    /** ADR-0036: absent when `BITBUCKET_TOKEN` is not set. */
    readonly bitbucket?: CloneOnDemandOptions['bitbucket'];
    /** Overrides the clone URL; defaults to GitHub over HTTPS with `token` (tests only). */
    readonly cloneUrl?: (ref: RepoRef, token: string) => string;
  };
}

interface SourceRepo {
  readonly repoPath: string;
  readonly remote: string;
  readonly baseBranch: string;
}

const TASK_ID = /^T-\d+$/;

/** Where the engine leaves what it precomputed for a `ui_check` worker, inside its worktree. */
const CHECK_DIR = '.jarvis';

/**
 * DSP-01: one branch and one worktree per task. Removes only local worktrees and
 * the local branches its own failed calls made; never deletes anything on the remote (SEC-02, DSP-06).
 */
export class GitWorktreeManager implements WorktreeManager {
  constructor(private readonly options: GitWorktreeManagerOptions) {}

  async create(
    taskId: string,
    targetRepo?: TargetRepo | null,
    request: BranchRequest = { name: `jarvis/${taskId}` },
  ): Promise<Worktree> {
    if (!TASK_ID.test(taskId)) {
      throw new Error(`Invalid task id: ${JSON.stringify(taskId)}`);
    }
    const { worktreesDir } = this.options;
    let branch = request.name;
    const path = join(worktreesDir, taskId);

    if (existsSync(path)) {
      const current = (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: path })).trim();
      if (current !== branch) {
        throw new Error(`Worktree ${path} exists but is on "${current}", expected "${branch}"`);
      }
      return { branch, path };
    }

    await mkdir(worktreesDir, { recursive: true });
    const source = await this.resolveSourceRepo(targetRepo ?? null);

    if (request.fresh !== true && (await this.branchExists(branch, source))) {
      await runGit(['worktree', 'add', path, branch], { cwd: source.repoPath });
      return { branch, path, created: { worktree: true, branch: false } };
    }

    const base = await this.resolveBase(source);
    if (request.fresh === true) {
      const taken = [
        ...(await this.localBranches(source.repoPath)),
        ...(await this.remoteBranches(source)),
      ];
      branch = freeName(request.name, [...taken, source.baseBranch]);
    }
    await runGit(['worktree', 'add', '-b', branch, path, base], { cwd: source.repoPath });
    return { branch, path, created: { worktree: true, branch: true } };
  }

  /** ADR-0018: stand a worktree on an existing PR's head, on a `jarvis-check/*` branch. */
  async createForPullRequest(
    taskId: string,
    targetRepo: TargetRepo | null,
    prNumber: number,
  ): Promise<Worktree> {
    if (!TASK_ID.test(taskId)) {
      throw new Error(`Invalid task id: ${JSON.stringify(taskId)}`);
    }
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      throw new Error(`Invalid pull request number: ${JSON.stringify(prNumber)}`);
    }
    const { worktreesDir } = this.options;
    const branch = `jarvis-check/${taskId}`;
    const path = join(worktreesDir, taskId);

    if (existsSync(path)) {
      const current = (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: path })).trim();
      if (current !== branch) {
        throw new Error(`Worktree ${path} exists but is on "${current}", expected "${branch}"`);
      }
      // A worktree from before the engine precomputed the diff gets it on first reuse.
      if (!existsSync(join(path, CHECK_DIR, 'diff.patch'))) {
        await this.writeDiffForCheck(path, await this.resolveSourceRepo(targetRepo));
      }
      return { branch, path };
    }

    await mkdir(worktreesDir, { recursive: true });
    const source = await this.resolveSourceRepo(targetRepo);

    // A branch left by an earlier attempt at the same task is the same PR's head: reuse it rather
    // than force-fetching over it.
    const created = { worktree: false, branch: false };
    try {
      if (!(await this.branchExists(branch, source))) {
        await runGit(['fetch', source.remote, `pull/${prNumber}/head:${branch}`], {
          cwd: source.repoPath,
        });
        created.branch = true;
      }
      await runGit(['worktree', 'add', path, branch], { cwd: source.repoPath });
      created.worktree = true;
      // Fails on a pull request with no merge base with the base branch.
      await this.writeDiffForCheck(path, source);
    } catch (error) {
      // Best effort: the caller needs the reason the checkout failed, not a cleanup error.
      await this.undo(path, branch, created, source.repoPath).catch(() => undefined);
      throw error;
    }
    return { branch, path, created };
  }

  /** docs/specs/research-tasks.md: a detached worktree on the base branch, or an empty directory. */
  async createForResearch(taskId: string, targetRepo: TargetRepo | null): Promise<Worktree> {
    if (!TASK_ID.test(taskId)) {
      throw new Error(`Invalid task id: ${JSON.stringify(taskId)}`);
    }
    const { worktreesDir } = this.options;
    const path = join(worktreesDir, taskId);
    const branch = targetRepo === null ? '' : this.baseBranchOfTarget(targetRepo);
    if (existsSync(path)) return { branch, path };

    const created = { worktree: true, branch: false };
    if (targetRepo === null) {
      await mkdir(path, { recursive: true });
      return { branch, path, created };
    }
    await mkdir(worktreesDir, { recursive: true });
    const source = await this.resolveSourceRepo(targetRepo);
    const base = await this.resolveBase(source);
    await runGit(['worktree', 'add', '--detach', path, base], { cwd: source.repoPath });
    return { branch, path, created };
  }

  async discard(worktree: Worktree): Promise<void> {
    const { created } = worktree;
    if (created === undefined || !created.worktree) return;
    const repoPath = await this.mainRepoOf(worktree.path);
    await this.undo(worktree.path, worktree.branch, created, repoPath);
  }

  async inspect(
    taskId: string,
    targetRepo: TargetRepo | null,
    options: { readonly sandboxed?: boolean } = {},
  ): Promise<WorktreeInspection | null> {
    const path = this.pathOf(taskId);
    if (!existsSync(path)) return null;
    if (!existsSync(join(path, '.git'))) {
      const entries = (await readdir(path)).filter((entry) => entry !== CHECK_DIR);
      return { kind: 'dir', path, entries };
    }
    const head = (await runGit(['rev-parse', 'HEAD'], { cwd: path })).trim();
    // Untracked files are listed, ignored ones (dependencies, build output) are not.
    // A sandboxed executor can write a submodule's config, so git stays out and the folder is read.
    const sandboxed = options.sandboxed === true;
    const unseen = sandboxed
      ? await populated(path, gitlinksOf(await runGit([...LIST_INDEX], { cwd: path })))
      : [];
    const changes = (
      await runGit(['status', '--porcelain', ...(sandboxed ? ['--ignore-submodules=all'] : [])], {
        cwd: path,
      })
    )
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => line.slice(3))
      .filter((file) => file !== CHECK_DIR && !file.startsWith(`${CHECK_DIR}/`))
      .concat(unseen);
    // Same remote as `resolveSourceRepo`: the configured one for the default repo, `origin` for a clone.
    const remote = targetRepo === null ? this.options.remote : 'origin';
    try {
      // --prune: a branch deleted on the remote since the last fetch no longer counts.
      await runGit(['fetch', '--prune', '--no-recurse-submodules', remote], { cwd: path });
    } catch (error) {
      const remoteError = error instanceof Error ? error.message : String(error);
      return { kind: 'git', path, head, changes, onRemoteBranch: false, remoteError };
    }
    const containing = await runGit(['branch', '-r', '--contains', head, '--format=%(refname)'], {
      cwd: path,
    });
    const onRemoteBranch = containing
      .split('\n')
      .some((ref) => ref.startsWith(`refs/remotes/${remote}/`));
    return { kind: 'git', path, head, changes, onRemoteBranch, remoteError: null };
  }

  async remove(taskId: string): Promise<void> {
    const path = this.pathOf(taskId);
    if (!existsSync(path)) return;
    await this.undo(path, '', { worktree: true, branch: false }, await this.mainRepoOf(path));
  }

  async renameBranch(taskId: string, from: string): Promise<string> {
    const repoPath = await this.mainRepoOf(this.pathOf(taskId));
    if (repoPath === null) throw new Error(`Task ${taskId} has no git worktree`);
    // `from` counts as taken: the result is always another name.
    const to = freeName(from, [...(await this.localBranches(repoPath)), from]);
    // The worker can write this repository: its hooks must not run for the engine.
    await runGit(['-c', 'core.hooksPath=/dev/null', 'branch', '-m', from, to], { cwd: repoPath });
    return to;
  }

  private async localBranches(repoPath: string): Promise<string[]> {
    const out = await runGit(['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads'], {
      cwd: repoPath,
    });
    return out.split('\n').filter((name) => name !== '');
  }

  /** Empty when the remote cannot be asked: the first push refuses a taken name anyway. */
  private async remoteBranches(source: SourceRepo): Promise<string[]> {
    try {
      const out = await runGit(['ls-remote', '--heads', source.remote], { cwd: source.repoPath });
      return out
        .split('\n')
        .map((line) => line.split('\trefs/heads/')[1] ?? '')
        .filter((name) => name !== '');
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      return [];
    }
  }

  private pathOf(taskId: string): string {
    if (!TASK_ID.test(taskId)) throw new Error(`Invalid task id: ${JSON.stringify(taskId)}`);
    return join(this.options.worktreesDir, taskId);
  }

  /** The repository a git worktree belongs to; null for a plain directory. */
  private async mainRepoOf(path: string): Promise<string | null> {
    if (!existsSync(join(path, '.git'))) return null;
    const common = await runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path,
    });
    return dirname(common.trim());
  }

  /** Local only: the worktree (or plain directory) and, when this engine made it, the branch. */
  private async undo(
    path: string,
    branch: string,
    created: { readonly worktree: boolean; readonly branch: boolean },
    repoPath: string | null,
  ): Promise<void> {
    if (created.worktree) {
      if (repoPath === null) {
        await rm(path, { recursive: true, force: true });
      } else {
        // --force: `.jarvis/` and the files the check already judged are untracked.
        await runGit(['worktree', 'remove', '--force', path], { cwd: repoPath });
      }
    }
    if (created.branch && repoPath !== null) {
      await runGit(['branch', '-D', branch], { cwd: repoPath });
    }
  }

  /** ADR-0021: a cited file counts only if it is a regular file inside the worktree. */
  async hasFile(worktreePath: string, relativePath: string): Promise<boolean> {
    const root = resolve(worktreePath);
    const target = resolve(root, relativePath);
    if (target !== root && !target.startsWith(`${root}${sep}`)) return false;
    try {
      return (await stat(target)).isFile();
    } catch {
      return false;
    }
  }

  /**
   * ADR-0018: a `ui_check` worker has no shell, so the engine computes the diff it will read —
   * `.jarvis/changed-files.txt` and `.jarvis/diff.patch` at the worktree root. `--output` writes
   * straight to the file, so a large pull request never hits a stdout buffer, and the merge-base
   * form (`base...HEAD`) shows the pull request's own changes, not the base branch's drift.
   */
  private async writeDiffForCheck(worktreePath: string, source: SourceRepo): Promise<void> {
    const base = await this.resolveBase(source);
    const dir = join(worktreePath, CHECK_DIR);
    await mkdir(dir, { recursive: true });
    await runGit(
      ['diff', '--name-status', `${base}...HEAD`, `--output=${join(dir, 'changed-files.txt')}`],
      { cwd: worktreePath },
    );
    await runGit(['diff', `${base}...HEAD`, `--output=${join(dir, 'diff.patch')}`], {
      cwd: worktreePath,
    });
  }

  /** The configured default repo, or a target repo resolved and cloned on demand (ADR-0012). */
  private async resolveSourceRepo(targetRepo: TargetRepo | null): Promise<SourceRepo> {
    const { repoPath, remote, baseBranch } = this.options;
    if (targetRepo === null) return { repoPath, remote, baseBranch };

    if (this.options.targetRepos === undefined) {
      throw new NonRetryableStartError(
        `GitWorktreeManager: task targets "${targetRepo.owner}/${targetRepo.name}" but clone-on-demand is not configured`,
        `set up clone-on-demand (${targetRepo.host === 'bitbucket' ? 'BITBUCKET_TOKEN' : 'GITHUB_TOKEN'} and the repos allowlist in the engine config)`,
      );
    }
    const { resolver, reposRoot, token, bitbucket, cloneUrl } = this.options.targetRepos;
    const slug = repoSlug(targetRepo);
    let ref: RepoRef;
    try {
      ref = await resolver.resolve(slug);
    } catch (error) {
      if (!(error instanceof RepoNotAllowedError)) throw error;
      throw new NonRetryableStartError(
        `GitWorktreeManager: ${error.message}`,
        `add "${slug}" to repos.allow in the engine config`,
      );
    }
    const cloneOptions: CloneOnDemandOptions = {
      reposRoot,
      token,
      ...(bitbucket === undefined ? {} : { bitbucket }),
      ...(cloneUrl === undefined ? {} : { cloneUrl }),
    };
    let clonedPath: string;
    try {
      clonedPath = await cloneOnDemand(ref, cloneOptions);
    } catch (error) {
      throw new NonRetryableStartError(
        `GitWorktreeManager: could not clone "${slug}": ${error instanceof Error ? error.message : String(error)}`,
        `check that ${targetRepo.host === 'bitbucket' ? 'BITBUCKET_TOKEN' : 'GITHUB_TOKEN'} can read the repository and that it exists`,
      );
    }
    return {
      repoPath: clonedPath,
      remote: 'origin',
      baseBranch: this.baseBranchOfTarget(targetRepo),
    };
  }

  private baseBranchOfTarget(target: TargetRepo): string {
    return this.options.baseBranchFor?.(target) ?? this.options.baseBranch;
  }

  private async branchExists(branch: string, source: SourceRepo): Promise<boolean> {
    try {
      await runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
        cwd: source.repoPath,
      });
      return true;
    } catch (error) {
      if (error instanceof GitError && error.exitCode === 1) return false;
      throw error;
    }
  }

  /** Fetches the base from the remote and returns the ref to branch from. */
  private async resolveBase(source: SourceRepo): Promise<string> {
    const { repoPath, remote, baseBranch } = source;
    try {
      await runGit(['fetch', remote, baseBranch], { cwd: repoPath });
      return `${remote}/${baseBranch}`;
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      // No such remote (e.g. a local-only repo in tests): fall back to the local base branch.
      const remotes = (await runGit(['remote'], { cwd: repoPath })).split('\n');
      if (remotes.includes(remote)) throw error;
      return baseBranch;
    }
  }
}

/** `wanted`, else `wanted-2`, `wanted-3`, …; a branch below a name (`name/x`) takes it too. */
function freeName(wanted: string, taken: readonly string[]): string {
  const isTaken = (name: string) => taken.some((t) => t === name || t.startsWith(`${name}/`));
  let name = wanted;
  for (let n = 2; isTaken(name); n += 1) name = `${wanted}-${n}`;
  return name;
}
