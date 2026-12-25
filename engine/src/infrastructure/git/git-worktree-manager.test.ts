import { NonRetryableStartError } from '../../application/errors.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AllowedRepoResolver } from './allowed-repo-resolver.js';
import { GitWorktreeManager } from './git-worktree-manager.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

describe('GitWorktreeManager', () => {
  let root: string;
  let repo: string;
  let worktreesDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'jarvis-git-'));
    repo = join(root, 'repo');
    worktreesDir = join(root, 'worktrees');
    execFileSync('git', ['init', '-b', 'main', repo]);
    git(repo, 'config', 'user.email', 't@example.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(repo, 'a.txt'), 'a');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'init');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const manager = (remote = 'origin') =>
    new GitWorktreeManager({ repoPath: repo, remote, baseBranch: 'main', worktreesDir });

  it('creates branch jarvis/<id> and a worktree (no remote: local base)', async () => {
    const wt = await manager().create('T-1');
    expect(wt).toMatchObject({ branch: 'jarvis/T-1', path: join(worktreesDir, 'T-1') });
    expect(git(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('jarvis/T-1');
    expect(existsSync(join(wt.path, 'a.txt'))).toBe(true);
  });

  it('branches from the fetched remote base when a remote exists', async () => {
    const bare = join(root, 'origin.git');
    execFileSync('git', ['clone', '--bare', repo, bare]);
    git(repo, 'remote', 'add', 'origin', bare);
    const wt = await manager().create('T-2');
    expect(git(wt.path, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'main'));
  });

  it('is idempotent', async () => {
    const first = await manager().create('T-1');
    const second = await manager().create('T-1');
    expect(second).toEqual({ branch: first.branch, path: first.path });
  });

  it('reuses an existing branch without a worktree', async () => {
    git(repo, 'branch', 'jarvis/T-3');
    const wt = await manager().create('T-3');
    expect(git(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('jarvis/T-3');
  });

  it('gives two tasks separate worktrees', async () => {
    const a = await manager().create('T-1');
    const b = await manager().create('T-2');
    expect(a.path).not.toBe(b.path);
    writeFileSync(join(a.path, 'a.txt'), 'changed');
    expect(git(b.path, 'status', '--porcelain')).toBe('');
  });

  describe('createForResearch (docs/specs/research-tasks.md)', () => {
    it('without a repo is an empty directory that is no repository and holds no branch', async () => {
      const wt = await manager().createForResearch('T-5', null);
      expect(wt).toMatchObject({ branch: '', path: join(worktreesDir, 'T-5') });
      expect(existsSync(wt.path)).toBe(true);
      expect(existsSync(join(wt.path, 'a.txt'))).toBe(false);
      expect(git(repo, 'branch', '--list', 'jarvis/*')).toBe('');
    });
  });

  it('rejects invalid task ids', async () => {
    for (const id of ['', 'T-', '../evil', 'T-1; rm -rf', 'x/T-1', '--force']) {
      await expect(manager().create(id)).rejects.toThrow(/Invalid task id/);
    }
  });

  it('fails when a configured remote cannot be fetched', async () => {
    git(repo, 'remote', 'add', 'origin', join(root, 'missing.git'));
    await expect(manager().create('T-4')).rejects.toThrow();
    expect(existsSync(join(worktreesDir, 'T-4'))).toBe(false);
  });

  describe('targetRepo (ADR-0012)', () => {
    let targetBare: string;
    let reposRoot: string;

    beforeEach(() => {
      const targetSource = join(root, 'target-source');
      targetBare = join(root, 'target.git');
      reposRoot = join(root, 'cloned-repos');
      execFileSync('git', ['init', '-b', 'main', targetSource]);
      git(targetSource, 'config', 'user.email', 't@example.com');
      git(targetSource, 'config', 'user.name', 'Test');
      git(targetSource, 'config', 'commit.gpgsign', 'false');
      writeFileSync(join(targetSource, 'b.txt'), 'b');
      git(targetSource, 'add', '.');
      git(targetSource, 'commit', '-m', 'init');
      execFileSync('git', ['clone', '--bare', targetSource, targetBare]);
    });

    const managerWithTargetRepos = () =>
      new GitWorktreeManager({
        repoPath: repo,
        remote: 'origin',
        baseBranch: 'main',
        worktreesDir,
        targetRepos: {
          resolver: new AllowedRepoResolver(
            { allow: ['owner/target'], allowOwnerRepos: false, allowSelf: false },
            { botLogin: () => Promise.resolve('irrelevant') },
            null,
          ),
          reposRoot,
          token: 'irrelevant',
          cloneUrl: () => targetBare,
        },
      });

    it('clones the target repo on demand and creates the worktree inside it', async () => {
      const wt = await managerWithTargetRepos().create('T-5', { owner: 'owner', name: 'target' });
      expect(wt.path).toBe(join(worktreesDir, 'T-5'));
      expect(existsSync(join(wt.path, 'b.txt'))).toBe(true);
      expect(existsSync(join(reposRoot, 'owner', 'target'))).toBe(true);
    });

    it('createForResearch: a detached checkout of the base, with no jarvis/ branch (research)', async () => {
      const wt = await managerWithTargetRepos().createForResearch('T-5', {
        owner: 'owner',
        name: 'target',
      });
      expect(wt).toMatchObject({ branch: 'main', path: join(worktreesDir, 'T-5') });
      expect(existsSync(join(wt.path, 'b.txt'))).toBe(true);
      expect(git(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
      expect(git(join(reposRoot, 'owner', 'target'), 'branch', '--list', 'jarvis/*')).toBe('');
      expect(
        await managerWithTargetRepos().createForResearch('T-5', { owner: 'owner', name: 'target' }),
      ).toEqual({ branch: wt.branch, path: wt.path });
    });

    it('branches a target repo from its own base branch, slash and all', async () => {
      const source = join(root, 'target-source');
      git(source, 'checkout', '-q', '-b', 'release/next');
      writeFileSync(join(source, 'next.txt'), 'next');
      git(source, 'add', '.');
      git(source, 'commit', '-qm', 'next');
      git(source, 'push', '-q', targetBare, 'release/next');
      const manager = new GitWorktreeManager({
        repoPath: repo,
        remote: 'origin',
        baseBranch: 'main',
        baseBranchFor: () => 'release/next',
        worktreesDir,
        targetRepos: {
          resolver: new AllowedRepoResolver(
            { allow: ['owner/target'], allowOwnerRepos: false, allowSelf: false },
            { botLogin: () => Promise.resolve('irrelevant') },
            null,
          ),
          reposRoot,
          token: 'irrelevant',
          cloneUrl: () => targetBare,
        },
      });

      const wt = await manager.create('T-6', { owner: 'owner', name: 'target' });

      expect(existsSync(join(wt.path, 'next.txt'))).toBe(true);
    });

    it('never touches the default repo.path when a target repo is given', async () => {
      await managerWithTargetRepos().create('T-5', { owner: 'owner', name: 'target' });
      expect(existsSync(join(worktreesDir, 'T-5', 'a.txt'))).toBe(false);
    });

    it('still uses the default repo when no target repo is given', async () => {
      const wt = await managerWithTargetRepos().create('T-1');
      expect(existsSync(join(wt.path, 'a.txt'))).toBe(true);
    });

    it('inspects and removes a worktree of a cloned target repo against origin (T-40)', async () => {
      const target = { owner: 'owner', name: 'target' };
      const m = managerWithTargetRepos();
      await m.create('T-5', target);
      const clone = join(reposRoot, 'owner', 'target');
      git(join(worktreesDir, 'T-5'), 'push', 'origin', 'jarvis/T-5');

      expect(await m.inspect('T-5', target)).toMatchObject({ onRemoteBranch: true, changes: [] });
      await m.remove('T-5');

      expect(existsSync(join(worktreesDir, 'T-5'))).toBe(false);
      expect(git(clone, 'worktree', 'list')).not.toContain('T-5');
      expect(git(clone, 'branch', '--list', 'jarvis/T-5')).toContain('jarvis/T-5');
    });

    it('rejects a target repo outside the allow-list without cloning', async () => {
      await expect(
        managerWithTargetRepos().create('T-6', { owner: 'someone', name: 'else' }),
      ).rejects.toBeInstanceOf(NonRetryableStartError);
      expect(existsSync(join(reposRoot, 'someone'))).toBe(false);
    });

    it('fails clearly when targetRepo is given but clone-on-demand is not configured', async () => {
      await expect(manager().create('T-7', { owner: 'owner', name: 'target' })).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof NonRetryableStartError &&
          /clone-on-demand is not configured/.test(error.message),
      );
    });
  });

  describe('createForPullRequest (ADR-0018)', () => {
    /** A bare origin that carries a PR head the way GitHub does: `refs/pull/<n>/head`. */
    const originWithPullRequest = (sha?: string): string => {
      const bare = join(root, 'origin.git');
      execFileSync('git', ['clone', '--bare', repo, bare]);
      git(repo, 'remote', 'add', 'origin', bare);
      git(repo, 'checkout', '-b', 'contributor');
      writeFileSync(join(repo, 'b.txt'), 'from the pull request');
      git(repo, 'add', '.');
      git(repo, 'commit', '-m', 'the change');
      const head = sha ?? git(repo, 'rev-parse', 'HEAD');
      git(repo, 'push', 'origin', `contributor:refs/pull/41/head`);
      git(repo, 'checkout', 'main');
      git(repo, 'branch', '-D', 'contributor');
      return head;
    };

    it("stands the worktree on the pull request's head, on a jarvis-check branch (AC-43)", async () => {
      const head = originWithPullRequest();

      const wt = await manager().createForPullRequest('T-7', null, 41);

      expect(wt).toMatchObject({ branch: 'jarvis-check/T-7', path: join(worktreesDir, 'T-7') });
      expect(git(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('jarvis-check/T-7');
      expect(git(wt.path, 'rev-parse', 'HEAD')).toBe(head);
      expect(existsSync(join(wt.path, 'b.txt'))).toBe(true);
      // The precomputed diff a shell-less ui_check worker reads (ADR-0018).
      expect(readFileSync(join(wt.path, '.jarvis', 'changed-files.txt'), 'utf8')).toContain(
        'b.txt',
      );
      expect(readFileSync(join(wt.path, '.jarvis', 'diff.patch'), 'utf8')).toContain(
        'from the pull request',
      );
    });

    it('is idempotent: the second call returns the same worktree', async () => {
      originWithPullRequest();
      const manager1 = manager();

      const first = await manager1.createForPullRequest('T-7', null, 41);
      const second = await manager1.createForPullRequest('T-7', null, 41);

      expect(second).toEqual({ branch: first.branch, path: first.path });
    });

    it('fails loudly when the pull request head is not there', async () => {
      const bare = join(root, 'origin.git');
      execFileSync('git', ['clone', '--bare', repo, bare]);
      git(repo, 'remote', 'add', 'origin', bare);

      await expect(manager().createForPullRequest('T-7', null, 999)).rejects.toThrow();
      expect(existsSync(join(worktreesDir, 'T-7'))).toBe(false);
    });

    it('refuses a bad task id or pull request number before touching git', async () => {
      await expect(manager().createForPullRequest('../../etc', null, 41)).rejects.toThrow(
        /Invalid task id/,
      );
      await expect(manager().createForPullRequest('T-7', null, 0)).rejects.toThrow(
        /Invalid pull request number/,
      );
      await expect(manager().createForPullRequest('T-7', null, 1.5)).rejects.toThrow(
        /Invalid pull request number/,
      );
    });

    it('removes the worktree and the branch it made when the pull request has no merge base (T-40)', async () => {
      const bare = join(root, 'origin.git');
      execFileSync('git', ['clone', '--bare', repo, bare]);
      git(repo, 'remote', 'add', 'origin', bare);
      git(repo, 'checkout', '--orphan', 'unrelated');
      writeFileSync(join(repo, 'c.txt'), 'no shared history');
      git(repo, 'add', '.');
      git(repo, 'commit', '-m', 'orphan');
      git(repo, 'push', 'origin', 'unrelated:refs/pull/42/head');
      git(repo, 'checkout', '-f', 'main');

      await expect(manager().createForPullRequest('T-8', null, 42)).rejects.toThrow();

      expect(existsSync(join(worktreesDir, 'T-8'))).toBe(false);
      expect(git(repo, 'branch', '--list', 'jarvis-check/T-8')).toBe('');
      expect(git(repo, 'worktree', 'list')).not.toContain('T-8');
    });

    it('keeps a check branch that existed before a failed checkout (T-40)', async () => {
      originWithPullRequest();
      git(repo, 'checkout', '--orphan', 'unrelated');
      writeFileSync(join(repo, 'c.txt'), 'no shared history');
      git(repo, 'add', '.');
      git(repo, 'commit', '-m', 'orphan');
      git(repo, 'branch', 'jarvis-check/T-8');
      git(repo, 'checkout', '-f', 'main');

      await expect(manager().createForPullRequest('T-8', null, 41)).rejects.toThrow();

      expect(existsSync(join(worktreesDir, 'T-8'))).toBe(false);
      expect(git(repo, 'branch', '--list', 'jarvis-check/T-8')).toContain('jarvis-check/T-8');
    });

    it('keeps a check branch out of the way of a task branch at the same path', async () => {
      originWithPullRequest();
      const m = manager();
      await m.createForPullRequest('T-7', null, 41);

      // The same task id as a build task: the path is taken, and by a different branch.
      await expect(m.create('T-7')).rejects.toThrow(/exists but is on "jarvis-check\/T-7"/);
    });
  });

  describe('discard (T-40, AC1–AC3)', () => {
    it('removes the worktree and the branch a create made', async () => {
      const m = manager();
      const wt = await m.create('T-1');
      await m.discard(wt);
      expect(existsSync(wt.path)).toBe(false);
      expect(git(repo, 'branch', '--list', 'jarvis/T-1')).toBe('');
      expect(git(repo, 'worktree', 'list')).not.toContain('T-1');
    });

    it('keeps a branch that existed before the create', async () => {
      git(repo, 'branch', 'jarvis/T-3');
      const m = manager();
      await m.discard(await m.create('T-3'));
      expect(existsSync(join(worktreesDir, 'T-3'))).toBe(false);
      expect(git(repo, 'branch', '--list', 'jarvis/T-3')).toContain('jarvis/T-3');
    });

    it('leaves a worktree the create only reused', async () => {
      const m = manager();
      await m.create('T-1');
      await m.discard(await m.create('T-1'));
      expect(existsSync(join(worktreesDir, 'T-1'))).toBe(true);
      expect(git(repo, 'branch', '--list', 'jarvis/T-1')).toContain('jarvis/T-1');
    });

    it('removes a research directory without a repo', async () => {
      const m = manager();
      const wt = await m.createForResearch('T-5', null);
      await m.discard(wt);
      expect(existsSync(wt.path)).toBe(false);
    });
  });

  describe('inspect and remove (T-40)', () => {
    let bare: string;

    beforeEach(() => {
      bare = join(root, 'origin.git');
      execFileSync('git', ['clone', '--bare', repo, bare]);
      git(repo, 'remote', 'add', 'origin', bare);
    });

    /** A task worktree with one commit of its own, pushed to the remote. */
    const pushedTask = async (taskId = 'T-1') => {
      const wt = await manager().create(taskId);
      writeFileSync(join(wt.path, 'work.txt'), 'work');
      git(wt.path, 'add', '.');
      git(
        wt.path,
        '-c',
        'user.email=t@example.com',
        '-c',
        'user.name=Test',
        'commit',
        '-m',
        'work',
      );
      git(wt.path, 'push', 'origin', wt.branch);
      return wt;
    };

    it('is null when the task has no worktree', async () => {
      expect(await manager().inspect('T-9', null)).toBeNull();
    });

    it('reports a pushed, clean worktree as on a remote branch with no changes', async () => {
      const wt = await pushedTask();
      expect(await manager().inspect('T-1', null)).toEqual({
        kind: 'git',
        path: wt.path,
        head: git(wt.path, 'rev-parse', 'HEAD'),
        changes: [],
        onRemoteBranch: true,
        remoteError: null,
      });
    });

    it('does not count .jarvis/ or ignored files as changes, but counts untracked and staged ones (AC7)', async () => {
      const wt = await pushedTask();
      mkdirSync(join(wt.path, '.jarvis'));
      writeFileSync(join(wt.path, '.jarvis', 'diff.patch'), 'x');
      expect(await manager().inspect('T-1', null)).toMatchObject({ changes: [] });

      writeFileSync(join(wt.path, '.gitignore'), 'node_modules/\n');
      git(wt.path, 'add', '.gitignore');
      git(
        wt.path,
        '-c',
        'user.email=t@example.com',
        '-c',
        'user.name=Test',
        'commit',
        '-m',
        'ignore',
      );
      git(wt.path, 'push', 'origin', wt.branch);
      mkdirSync(join(wt.path, 'node_modules'));
      writeFileSync(join(wt.path, 'node_modules', 'dep.js'), '');
      expect(await manager().inspect('T-1', null)).toMatchObject({ changes: [] });

      writeFileSync(join(wt.path, 'new.txt'), 'untracked');
      expect(await manager().inspect('T-1', null)).toMatchObject({ changes: ['new.txt'] });

      rmSync(join(wt.path, 'new.txt'));
      writeFileSync(join(wt.path, 'a.txt'), 'staged');
      git(wt.path, 'add', 'a.txt');
      expect(await manager().inspect('T-1', null)).toMatchObject({ changes: ['a.txt'] });
    });

    it('reports a commit on no remote branch, also after its branch is deleted on the remote (AC8)', async () => {
      const wt = await pushedTask();
      git(
        wt.path,
        '-c',
        'user.email=t@example.com',
        '-c',
        'user.name=Test',
        'commit',
        '--allow-empty',
        '-m',
        'local',
      );
      expect(await manager().inspect('T-1', null)).toMatchObject({ onRemoteBranch: false });

      git(wt.path, 'push', 'origin', wt.branch);
      expect(await manager().inspect('T-1', null)).toMatchObject({ onRemoteBranch: true });

      git(bare, 'branch', '-D', wt.branch);
      expect(await manager().inspect('T-1', null)).toMatchObject({
        onRemoteBranch: false,
        remoteError: null,
      });
    });

    it('reports an unreachable remote instead of throwing (AC9)', async () => {
      await pushedTask();
      git(repo, 'remote', 'set-url', 'origin', join(root, 'gone.git'));
      const inspection = await manager().inspect('T-1', null);
      expect(inspection).toMatchObject({ onRemoteBranch: false });
      expect(inspection?.kind === 'git' && inspection.remoteError).toBeTruthy();
    });

    it('lists a research directory without .jarvis (AC10)', async () => {
      const m = manager();
      const wt = await m.createForResearch('T-5', null);
      mkdirSync(join(wt.path, '.jarvis'));
      expect(await m.inspect('T-5', null)).toEqual({ kind: 'dir', path: wt.path, entries: [] });
      writeFileSync(join(wt.path, 'notes.md'), 'x');
      expect(await m.inspect('T-5', null)).toMatchObject({ entries: ['notes.md'] });
      await m.remove('T-5');
      expect(existsSync(wt.path)).toBe(false);
    });

    it('removes the worktree locally and keeps the local and the remote branch (AC4, AC11)', async () => {
      const wt = await pushedTask();
      mkdirSync(join(wt.path, '.jarvis'));
      writeFileSync(join(wt.path, '.jarvis', 'diff.patch'), 'x');

      await manager().remove('T-1');

      expect(existsSync(wt.path)).toBe(false);
      expect(git(repo, 'worktree', 'list')).not.toContain('T-1');
      expect(git(repo, 'branch', '--list', 'jarvis/T-1')).toContain('jarvis/T-1');
      expect(git(bare, 'branch', '--list', 'jarvis/T-1')).toContain('jarvis/T-1');
      await expect(manager().remove('T-1')).resolves.toBeUndefined();
    });
  });
});

describe('GitWorktreeManager: task branch names', () => {
  let root: string;
  let repo: string;
  let bare: string;
  let worktreesDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'jarvis-git-'));
    repo = join(root, 'repo');
    bare = join(root, 'origin.git');
    worktreesDir = join(root, 'worktrees');
    execFileSync('git', ['init', '-b', 'main', repo]);
    git(repo, 'config', 'user.email', 't@example.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(repo, 'a.txt'), 'a');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'init');
    execFileSync('git', ['clone', '--quiet', '--bare', repo, bare]);
    git(repo, 'remote', 'add', 'origin', bare);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const manager = () =>
    new GitWorktreeManager({ repoPath: repo, remote: 'origin', baseBranch: 'main', worktreesDir });

  it('suffixes a name taken locally or on the remote, and restores by the stored name', async () => {
    git(repo, 'branch', 'feat/login');
    git(repo, 'push', '--quiet', bare, 'main:refs/heads/feat/login-2');

    const wt = await manager().create('T-1', null, { name: 'feat/login', fresh: true });
    expect(wt.branch).toBe('feat/login-3');

    await manager().remove('T-1');
    const again = await manager().create('T-1', null, { name: wt.branch });
    expect(git(again.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat/login-3');
  });

  it('renames a task branch to the next free name', async () => {
    const wt = await manager().create('T-1', null, { name: 'fix/x', fresh: true });
    git(repo, 'branch', 'fix/x-2');

    expect(await manager().renameBranch('T-1', 'fix/x')).toBe('fix/x-3');
    expect(git(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('fix/x-3');
  });
});
