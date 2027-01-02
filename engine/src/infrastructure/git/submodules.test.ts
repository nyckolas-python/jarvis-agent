import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitWorktree } from './commit-worktree.js';
import { git, makeFixture, type Fixture } from './git-branch-publisher.fixture.js';
import { GitBranchPublisher } from './git-branch-publisher.js';
import { GitWorktreeManager } from './git-worktree-manager.js';

let fx: Fixture;
let sub: string;
let marker: string;

/** The task worktree with one populated submodule, `sub`, already in the index. */
beforeEach(async () => {
  fx = await makeFixture();
  marker = join(fx.root, 'ran-on-host');
  const source = join(fx.root, 'library');
  execFileSync('git', ['init', '-q', '-b', 'main', source]);
  writeFileSync(join(source, 'lib.txt'), 'one');
  git(source, 'add', '.');
  git(source, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'one');
  git(fx.worktree, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'sub');
  git(fx.worktree, 'commit', '-qm', 'add sub');
  sub = join(fx.worktree, 'sub');
  git(sub, 'config', 'user.email', 't@example.com');
  git(sub, 'config', 'user.name', 'Test');
});

afterEach(() => fx.cleanup());

/** What a sandboxed executor could plant: a program git runs when it looks into the submodule. */
const plant = () => {
  git(sub, 'config', 'core.fsmonitor', `touch ${marker}; false`);
  git(sub, 'config', 'filter.planted.clean', `touch ${marker}; cat`);
  writeFileSync(join(sub, '.gitattributes'), '* filter=planted\n');
  writeFileSync(join(sub, 'lib.txt'), 'two');
};

const publisher = () =>
  new GitBranchPublisher({
    token: 'test-token',
    worktreesDir: fx.worktreesDir,
    baseBranch: 'main',
    remote: 'origin',
    env: { PATH: process.env['PATH'], HOME: process.env['HOME'] },
  });

const manager = () =>
  new GitWorktreeManager({
    repoPath: fx.repo,
    remote: 'origin',
    baseBranch: 'main',
    worktreesDir: fx.worktreesDir,
  });

const changesOf = async (sandboxed: boolean) => {
  const found = await manager().inspect('T-1', null, { sandboxed });
  return found?.kind === 'git' ? found.changes : [];
};

const movePointer = () => {
  writeFileSync(join(sub, 'lib.txt'), 'moved');
  git(sub, 'commit', '-qam', 'moved');
};

describe('F-25: the engine commit never enters a submodule', () => {
  it('runs nothing from a submodule config, even when the scan misses it', async () => {
    plant();
    writeFileSync(join(fx.worktree, 'work.txt'), 'work');

    const result = await commitWorktree({
      cwd: fx.worktree,
      taskId: 'T-1',
      baseBranch: 'main',
      message: 'feat: work',
      env: process.env,
      // The race: the repository appears after the scan.
      findNested: async () => null,
    });

    expect(result).toMatchObject({ ok: true });
    expect(existsSync(marker)).toBe(false);
    expect(git(fx.worktree, 'show', '--name-only', '--format=', 'HEAD')).toBe('work.txt');
  });
});

describe('F-27: the sweep sees submodule work', () => {
  it('reports uncommitted work in a submodule of a claude task', async () => {
    writeFileSync(join(sub, 'lib.txt'), 'edited');

    expect(await changesOf(false)).toContain('sub');
  });

  it('keeps a populated submodule of a sandboxed task without entering it', async () => {
    plant();

    expect(await changesOf(true)).toContain('sub');
    expect(existsSync(marker)).toBe(false);
  });
});

describe('F-27: the fetch of the sweep stays out of submodules too', () => {
  it('runs nothing from a submodule config when the remote moved the pointer', async () => {
    git(fx.worktree, 'push', '-q', 'origin', 'HEAD:main');
    git(fx.worktree, 'push', '-q', 'origin', 'HEAD:task');
    // Someone else moves the pointer on the remote.
    const other = join(fx.root, 'other');
    execFileSync('git', ['clone', '-q', '-b', 'task', fx.bare, other]);
    git(other, 'update-index', '--cacheinfo', `160000,${'1'.repeat(40)},sub`);
    git(other, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'moved');
    git(other, 'push', '-q', 'origin', 'HEAD:task');
    git(sub, 'config', 'remote.origin.uploadpack', `touch ${marker}; git-upload-pack`);

    await changesOf(true);

    expect(existsSync(marker)).toBe(false);
  });
});

describe('F-28: submodule pointer changes stay visible', () => {
  it('shows a committed pointer move in the diff and the changed files', async () => {
    git(fx.worktree, 'push', '-q', 'origin', 'HEAD:main');
    git(fx.repo, 'fetch', '-q', 'origin');
    movePointer();
    git(fx.worktree, 'commit', '-qam', 'move sub');

    expect(await publisher().diff('T-1')).toContain('Subproject commit');
    expect((await publisher().status('T-1')).changedFiles).toContain('sub');
  });

  it('reports an uncommitted pointer move of a claude task as dirty', async () => {
    movePointer();

    expect((await publisher().status('T-1')).dirtyFiles).toContain('sub');
  });

  it('reports a sandboxed task with files in a submodule as dirty, without entering it', async () => {
    plant();

    const status = await publisher().status('T-1', undefined, { sandboxed: true });

    expect(status.dirtyFiles).toContain('sub');
    expect(existsSync(marker)).toBe(false);
  });
});
