import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reviewersFor } from '../../application/code-host/reviewers-for.js';
import type { CodeHost } from '../../application/ports/code-host.js';
import { createRedactor } from '../config/redact.js';
import { AllowedRepoResolver } from '../git/allowed-repo-resolver.js';
import { cloneOnDemand } from '../git/clone-on-demand.js';
import { GitBranchPublisher } from '../git/git-branch-publisher.js';
import type { runGit } from '../git/run-git.js';
import { defaultGitHubRepo } from '../github/remote.js';
import { RoutingCodeHost } from './routing-code-host.js';

const account = { botLogin: () => Promise.resolve('acme') };
const resolver = (allow: string[]) =>
  new AllowedRepoResolver({ allow, allowOwnerRepos: true, allowSelf: false }, account, null);
const ref = { owner: 'acme', repo: 'widgets', host: 'bitbucket' } as const;

describe('which repository is a Bitbucket one (AC1)', () => {
  it('resolves only a bitbucket: entry of repos.allow', async () => {
    await expect(
      resolver(['bitbucket:acme/widgets']).resolve('bitbucket:acme/widgets'),
    ).resolves.toEqual(ref);
  });

  it.each([
    [['acme/widgets'], 'bitbucket:acme/widgets'],
    [[], 'bitbucket:acme/widgets'],
    [['bitbucket:acme/..'], 'bitbucket:acme/..'],
  ])('refuses with %j allowed: %s', async (allow, asked) => {
    await expect(resolver(allow).resolve(asked)).rejects.toThrow();
  });

  it('does not take a bitbucket entry for the default GitHub repository', () => {
    expect(defaultGitHubRepo(null, ['bitbucket:acme/widgets', 'o/r'])).toEqual({
      owner: 'o',
      repo: 'r',
    });
  });
});

describe('git for a Bitbucket repository (AC2, AC9)', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'jarvis-bb-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('clones under its own directory with a helper that reads the environment', async () => {
    const source = join(root, 'source');
    execFileSync('git', ['init', '-q', '-b', 'main', source]);
    const path = await cloneOnDemand(ref, {
      reposRoot: join(root, 'repos'),
      token: '',
      bitbucket: { token: 'tok-secret-123' },
      cloneUrl: () => source,
    });
    expect(path).toBe(join(root, 'repos', 'bitbucket.org', 'acme', 'widgets'));
    const ask = (env: Record<string, string>) =>
      execFileSync('git', ['credential', 'fill'], {
        cwd: path,
        input: 'protocol=https\nhost=bitbucket.org\n\n',
        encoding: 'utf8',
        env: { PATH: process.env['PATH'], GIT_CONFIG_GLOBAL: '/dev/null', ...env },
      });
    expect(ask({ BITBUCKET_TOKEN: 't' })).toContain('username=x-token-auth\npassword=t');
    expect(ask({ BITBUCKET_TOKEN: 't', BITBUCKET_EMAIL: 'e@example.com' })).toContain(
      'username=x-bitbucket-api-token-auth',
    );
  });

  it('names the missing variable', async () => {
    await expect(cloneOnDemand(ref, { reposRoot: root, token: 'gh' })).rejects.toThrow(
      'BITBUCKET_TOKEN',
    );
  });

  it('fetches the base over HTTPS with a header for bitbucket.org only', async () => {
    const calls: { args: readonly string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
    const recording: typeof runGit = (args, options) => {
      calls.push({ args, env: options.env });
      return Promise.resolve('content');
    };
    const publisher = new GitBranchPublisher({
      token: 'gh-token',
      bitbucket: { token: 'tok-secret-123' },
      worktreesDir: root,
      baseBranch: 'main',
      remote: 'origin',
      env: {},
      runGit: recording,
    });
    await publisher.baseFile({
      taskId: 'T-1',
      repo: { owner: 'acme', name: 'widgets', host: 'bitbucket' },
      path: 'AGENTS.md',
    });
    const fetch = calls.find((c) => c.args.includes('fetch'))!;
    expect(fetch.args).toContain('https://bitbucket.org/acme/widgets.git');
    expect(fetch.env?.['GIT_CONFIG_KEY_0']).toBe('http.https://bitbucket.org/.extraheader');
    expect(fetch.env?.['GIT_CONFIG_VALUE_0']).toBe(
      `AUTHORIZATION: Basic ${Buffer.from('x-token-auth:tok-secret-123').toString('base64')}`,
    );
    expect(fetch.args.join(' ')).not.toContain('tok-secret-123');
  });
});

describe('per host (AC7, AC9, AC12, AC13)', () => {
  it('routes by the repository host', async () => {
    const host = (name: string) => ({ botLogin: () => Promise.resolve(name) }) as CodeHost;
    const routing = new RoutingCodeHost(host('gh'), host('bb'));
    await expect(routing.botLogin()).resolves.toBe('gh');
    await expect(routing.botLogin({ owner: 'o', name: 'r' })).resolves.toBe('gh');
    await expect(routing.botLogin({ owner: 'o', name: 'r', host: 'bitbucket' })).resolves.toBe(
      'bb',
    );
  });

  it('keeps the reviewer lists apart', () => {
    const lists = { githubReviewers: ['gh'], bitbucketReviewers: ['{bb}'] };
    expect(reviewersFor(lists, null)).toEqual(['gh']);
    expect(reviewersFor(lists, { owner: 'o', name: 'r', host: 'bitbucket' })).toEqual(['{bb}']);
  });

  it('masks Bitbucket token shapes', () => {
    const redact = createRedactor([]);
    for (const prefix of ['ATATT3', 'ATCTT3']) {
      expect(redact(`x ${prefix}${'a1'.repeat(20)} y`)).toBe('x [redacted] y');
    }
  });
});
