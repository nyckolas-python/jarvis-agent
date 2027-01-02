import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executorRequest } from './codex-executor-sandbox.js';

describe('executorRequest', () => {
  let root: string;
  let cwd: string;
  const request = (readOnlyWorktree = false) =>
    executorRequest({
      cwd,
      readOnlyWorktree,
      artifactsDir: join(root, 'task'),
      sessionsDir: join(root, 'sessions'),
      emptyDir: join(root, 'empty'),
      skillDirs: [join(root, 'skills')],
      authFile: join(root, 'auth.json'),
      timeoutMs: 1000,
    });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cx-'));
    cwd = join(root, 'wt');
    await mkdir(join(cwd, 'pkg', '.codex'), { recursive: true });
    await mkdir(join(cwd, '.codex'));
    await writeFile(join(cwd, '.git'), `gitdir: ${root}/repo/.git/worktrees/wt\n`);
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('lists exactly the mounts, variables and hosts', async () => {
    const got = await request();
    expect(got.mounts.map((m) => [m.target ?? m.source, m.writable === true])).toEqual([
      [cwd, true],
      [join(root, 'task'), true],
      [join(root, 'task', 'checks'), false],
      [join(cwd, '.git'), false],
      [join(root, 'repo', '.git'), false],
      [join(cwd, '.codex'), false],
      [join(cwd, 'pkg', '.codex'), false],
      [join(root, 'skills'), false],
      ['/tmp/codex/auth.json', true],
      ['/tmp/codex/sessions', true],
    ]);
    expect(got.env).toEqual({ HOME: '/tmp', CODEX_HOME: '/tmp/codex' });
    expect(got.allowHosts).toEqual(['chatgpt.com', 'auth.openai.com', 'registry.npmjs.org']);
  });

  it('mounts the worktree read-only for research', async () => {
    expect((await request(true)).mounts[0]).toEqual({ source: cwd, writable: false });
  });

  it('refuses a .git pointer outside a worktree directory', async () => {
    await writeFile(join(cwd, '.git'), `gitdir: ${root}/a/b/c\n`);
    await expect(request()).rejects.toThrow('does not point to a git worktree');
  });

  it('refuses a .codex that is a link', async () => {
    await rm(join(cwd, '.codex'), { recursive: true });
    await symlink(root, join(cwd, '.codex'));
    await expect(request()).rejects.toThrow('is not a directory');
  });
});
