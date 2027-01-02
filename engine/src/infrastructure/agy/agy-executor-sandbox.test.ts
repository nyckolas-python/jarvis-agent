import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProcessSandbox } from '../../application/ports/process-sandbox.js';
import { agyAvailability, executorRequest } from './agy-executor-sandbox.js';

describe('agy executorRequest', () => {
  let root: string;
  let cwd: string;
  let state: string;
  const login = () => ({ token: join(root, 'token'), marker: join(root, 'marker') });
  const request = (readOnlyWorktree = false) =>
    executorRequest({
      cwd,
      readOnlyWorktree,
      artifactsDir: join(root, 'task'),
      stateDir: state,
      scratchDir: join(root, 'scratch'),
      socketDir: join(root, 'socket'),
      skillDirs: [join(root, 'skills')],
      login: login(),
      timeoutMs: 1000,
    });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ag-'));
    cwd = join(root, 'wt');
    state = join(root, 'state');
    await mkdir(join(cwd, 'pkg', '.agents'), { recursive: true });
    await mkdir(join(root, 'scratch'));
    await writeFile(join(cwd, '.git'), `gitdir: ${root}/repo/.git/worktrees/wt\n`);
    await writeFile(join(root, 'token'), 'secret');
    await writeFile(join(root, 'marker'), '');
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('lists exactly the mounts, variables and hosts', async () => {
    const got = await request();
    const cli = '/tmp/agy/.gemini/antigravity-cli';
    expect(got.mounts.map((m) => [m.target ?? m.source, m.writable === true])).toEqual([
      [cwd, true],
      [join(root, 'task'), true],
      [join(root, 'task', 'checks'), false],
      [join(cwd, '.git'), false],
      [join(root, 'repo', '.git'), false],
      [join(cwd, '.agents'), false],
      [join(cwd, '.agent'), false],
      [join(cwd, '_agents'), false],
      [join(cwd, '.gemini'), false],
      [join(cwd, 'pkg', '.agents'), false],
      [join(root, 'skills'), false],
      [cli, true],
      [`${cli}/settings.json`, false],
      ['/tmp/agy/.gemini/antigravity-unified-session', false],
      ['/run/sandbox/mcp', false],
      ['/run/sandbox/bridge.mjs', false],
    ]);
    expect(got.args).toEqual(['acp']);
    expect(got.env).toEqual({
      HOME: '/tmp/agy',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent',
    });
    expect(got.allowHosts).toContain('registry.npmjs.org');
    expect(got.allowHosts).not.toContain('www.googleapis.com');
    expect(got.allowHosts.some((host) => /github|bitbucket/.test(host))).toBe(false);
  });

  it('writes strict settings and a copy of the token', async () => {
    const got = await request();
    const settings = got.mounts.find((m) => m.target?.endsWith('settings.json'))!;
    expect(JSON.parse(await readFile(settings.source, 'utf8'))).toEqual({
      toolPermission: 'strict',
      allowNonWorkspaceAccess: false,
      trustedWorkspaces: [cwd],
    });
    expect(await readFile(join(state, 'antigravity-oauth-token-unified'), 'utf8')).toBe('secret');
  });

  it('does not write through a link agy left in its state folder', async () => {
    await mkdir(state);
    await writeFile(join(root, 'victim'), 'keep');
    await symlink(join(root, 'victim'), join(state, 'antigravity-oauth-token-unified'));
    await symlink(join(root, 'victim'), join(state, 'settings.json'));
    await request();
    expect(await readFile(join(root, 'victim'), 'utf8')).toBe('keep');
    expect((await lstat(join(state, 'antigravity-oauth-token-unified'))).isFile()).toBe(true);
  });

  it('mounts the worktree read-only for research', async () => {
    expect((await request(true)).mounts[0]).toEqual({ source: cwd, writable: false });
  });

  it('refuses a customization folder that is a link', async () => {
    await symlink(root, join(cwd, '.gemini'));
    await expect(request()).rejects.toThrow('is not a directory');
  });

  it('says why agy cannot be used', async () => {
    const sandbox = (version: string): ProcessSandbox => ({
      availability: async () => ({ available: true }),
      start: async () => {
        const { PassThrough } = await import('node:stream');
        const stdout = new PassThrough();
        stdout.end(`${version}\n`);
        return {
          status: 'ok',
          process: {
            stdin: new PassThrough(),
            stdout,
            stderr: new PassThrough(),
            done: new Promise((resolve) =>
              stdout.on('end', () =>
                resolve({ code: 0, signal: null, reason: 'exited', refused: [] }),
              ),
            ),
            kill: () => {},
          },
        };
      },
    });
    expect(await agyAvailability(sandbox('1.6.4'), login())).toEqual({ available: true });
    expect(await agyAvailability(sandbox('9.0.0'), login())).toMatchObject({
      available: false,
      reason: expect.stringContaining('9.0.0'),
    });
    await rm(join(root, 'token'));
    expect(await agyAvailability(sandbox('1.6.4'), login())).toMatchObject({ available: false });
  });
});
