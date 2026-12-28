import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { copyWorkspace } from './workspace-copy.js';

let dir: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
    .toString()
    .trim();

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sbx-copy-'));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

it('copies the worktree HEAD without remote, config or untracked files', async () => {
  const repo = join(dir, 'repo');
  const worktree = join(dir, 'worktree');
  const copy = join(dir, 'copy');
  execFileSync('git', ['init', '--quiet', '-b', 'main', repo]);
  writeFileSync(join(repo, 'a.txt'), 'a');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '--quiet', '-m', 'a');
  git(repo, 'config', 'credential.helper', 'store');
  git(repo, 'remote', 'add', 'origin', 'https://example.com/a.git');
  git(repo, 'checkout', '--quiet', '-b', 'other-task');
  writeFileSync(join(repo, 'other.txt'), 'other');
  git(repo, 'add', 'other.txt');
  git(repo, 'commit', '--quiet', '-m', 'other');
  const other = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '--quiet', 'main');
  git(repo, 'worktree', 'add', '--quiet', '-b', 'task', worktree);
  writeFileSync(join(worktree, 'b.txt'), 'b');
  git(worktree, 'add', 'b.txt');
  git(worktree, 'commit', '--quiet', '-m', 'b');
  writeFileSync(join(worktree, '.env'), 'SECRET=1');

  const head = await copyWorkspace(worktree, copy);

  expect(head).toBe(git(worktree, 'rev-parse', 'HEAD'));
  expect(git(copy, 'rev-parse', 'HEAD')).toBe(head);
  expect(git(copy, 'remote')).toBe('');
  expect(() => git(copy, 'cat-file', '-e', other)).toThrow();
  expect(readFileSync(join(copy, '.git', 'config'), 'utf8')).not.toMatch(/credential|example\.com/);
  expect(existsSync(join(copy, '.env'))).toBe(false);

  writeFileSync(join(copy, 'a.txt'), 'changed');
  expect(readFileSync(join(worktree, 'a.txt'), 'utf8')).toBe('a');
});

it('adds the untracked AGENTS.md of the clone root, hidden from git', async () => {
  const repo = join(dir, 'ruled');
  const worktree = join(dir, 'ruled-worktree');
  const copy = join(dir, 'ruled-copy');
  execFileSync('git', ['init', '--quiet', '-b', 'main', repo]);
  git(repo, 'commit', '--quiet', '--allow-empty', '-m', 'a');
  git(repo, 'worktree', 'add', '--quiet', '-b', 'task', worktree);
  writeFileSync(join(repo, 'AGENTS.md'), 'rules');

  await copyWorkspace(worktree, copy);

  expect(readFileSync(join(copy, 'AGENTS.md'), 'utf8')).toBe('rules');
  expect(git(copy, 'status', '--porcelain')).toBe('');
});
