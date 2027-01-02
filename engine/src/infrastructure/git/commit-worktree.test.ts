import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitWorktree } from './commit-worktree.js';
import { runGit } from './run-git.js';

describe('commitWorktree', () => {
  let cwd: string;
  const git = (...args: string[]) => runGit(args, { cwd });
  const commit = () =>
    commitWorktree({
      cwd,
      taskId: 'T-7',
      baseBranch: 'main',
      message: 'feat: x',
      env: process.env,
    });

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'commit-'));
    await git('init', '-q', '-b', 'main');
    await git('config', 'user.email', 't@example.invalid');
    await git('config', 'user.name', 't');
    await git('commit', '-q', '--allow-empty', '-m', 'init');
    await git('checkout', '-q', '-b', 'feat/x');
    await writeFile(join(cwd, 'a.txt'), 'a');
    await mkdir(join(cwd, '.jarvis'));
    await writeFile(join(cwd, '.jarvis', 'note'), 'n');
  });
  afterEach(() => rm(cwd, { recursive: true, force: true }));

  it('commits the work on the task branch and runs no hook', async () => {
    for (const hook of ['pre-commit', 'post-commit']) {
      const path = join(cwd, '.git', 'hooks', hook);
      await writeFile(path, '#!/bin/sh\ntouch hooked\nexit 1\n');
      await chmod(path, 0o755);
    }
    expect(await commit()).toMatchObject({ ok: true });
    expect(await git('show', '--name-only', '--format=%s')).toBe('feat: x\n\na.txt\n');
    expect(await git('status', '--porcelain')).not.toContain('hooked');
  });

  it('refuses the base branch', async () => {
    await git('checkout', '-q', 'main');
    expect(await commit()).toMatchObject({ ok: false });
  });

  it('refuses a nested repository', async () => {
    await mkdir(join(cwd, 'sub', '.git'), { recursive: true });
    expect(await commit()).toMatchObject({ ok: false });
  });
});
