import { describe, expect, it } from 'vitest';
import { branchName, isPublishableBranch } from './branch-name.js';

const base = { taskId: 'T-7', text: 'Fix the login timeout, ticket abc-123.' };

describe('branchName', () => {
  it('builds <type>/<KEY>-<slug> from a key written in the task', () => {
    expect(branchName({ ...base, type: 'fix', key: 'abc-123', slug: 'login-timeout' })).toEqual({
      ok: true,
      branch: 'fix/ABC-123-login-timeout',
    });
  });

  it.each(['ABC-12', 'XYZ-1', 'not a key'])('refuses the key %s', (key) => {
    expect(branchName({ ...base, key })).toMatchObject({ ok: false });
  });

  it('leaves the key out and defaults to feat', () => {
    expect(branchName({ ...base, slug: 'Login  Timeout!' })).toEqual({
      ok: true,
      branch: 'feat/login-timeout',
    });
  });

  it('cuts the slug to 40 characters and falls back to the task number', () => {
    expect(branchName({ ...base, slug: `${'a'.repeat(39)} bcd` })).toEqual({
      ok: true,
      branch: `feat/${'a'.repeat(39)}`,
    });
    expect(branchName({ ...base, slug: 'вхід' })).toEqual({ ok: true, branch: 'feat/task-7' });
  });
});

describe('isPublishableBranch', () => {
  it.each(['feat/a', 'fix/ABC-123-a-2', 'jarvis/T-7', 'jarvis/T-7-2'])('allows %s', (branch) => {
    expect(isPublishableBranch(branch, 'T-7', 'main')).toBe(true);
  });

  it.each(['main', 'develop', 'jarvis/T-8', 'jarvis-check/T-7', 'feat/a/b', 'feat/a:main'])(
    'refuses %s',
    (branch) => {
      expect(isPublishableBranch(branch, 'T-7', 'main')).toBe(false);
    },
  );

  it('refuses the base branch even when it looks like a task branch', () => {
    expect(isPublishableBranch('feat/next', 'T-7', 'feat/next')).toBe(false);
  });
});
