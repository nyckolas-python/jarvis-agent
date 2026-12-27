import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SandboxRequest } from '../../application/ports/process-sandbox.js';
import { BwrapSandbox, protectedPaths } from './bwrap-sandbox.js';

const logger = { info: () => {}, warn: () => {}, error: () => {} };
const make = (platform?: NodeJS.Platform) =>
  new BwrapSandbox({
    limits: () => ({ memory: '256m', cpus: 1, pids: 64 }),
    protectedPaths: protectedPaths(homedir(), join(homedir(), '.jarvis')),
    logger,
    ...(platform === undefined ? {} : { platform }),
  });

const request = (script: string, over: Partial<SandboxRequest> = {}): SandboxRequest => ({
  command: 'sh',
  args: ['-c', script],
  cwd: '/',
  env: {},
  mounts: [],
  allowHosts: [],
  timeoutMs: 30_000,
  ...over,
});

it('does not run anything outside Linux', async () => {
  const launch = await make('darwin').start(request('true'));
  expect(launch).toEqual({ status: 'unavailable', reason: 'needs Linux, not darwin' });
});

// CI runners may forbid user namespaces or have no user systemd: these run where both work.
const { available } = await make().availability();

describe.skipIf(!available)('a real sandbox', () => {
  let host: string;
  beforeAll(async () => {
    host = await mkdtemp(join(tmpdir(), 'sbx-real-'));
    process.env['SBX_ENGINE_ONLY'] = 'engine-only';
  });
  afterAll(async () => {
    delete process.env['SBX_ENGINE_ONLY'];
    await rm(host, { recursive: true, force: true });
  });

  const launched = async (req: SandboxRequest) => {
    const launch = await make().start(req);
    if (launch.status !== 'ok') throw new Error(launch.reason);
    return launch.process;
  };
  const run = async (req: SandboxRequest) => {
    const p = await launched(req);
    const [stdout, exit] = await Promise.all([text(p.stdout), p.done, text(p.stderr)]);
    return { stdout, ...exit };
  };

  it('passes stdin through and sees only the given variables', async () => {
    const p = await launched(
      request('read line; echo "$line $GIVEN"; cat /proc/1/environ; env', {
        env: { GIVEN: 'given' },
      }),
    );
    p.stdin.end('ping\n');
    const [stdout] = await Promise.all([text(p.stdout), p.done, text(p.stderr)]);
    expect(stdout).toContain('ping given');
    expect(stdout).not.toContain('engine-only');
  });

  it('writes only into writable mounts', async () => {
    const script = `echo a > ${host}/in; echo a > /usr/x; echo a > /x; true`;
    await run(request(script, { mounts: [{ source: host }] }));
    expect(existsSync(join(host, 'in'))).toBe(false);
    await run(request(script, { mounts: [{ source: host, writable: true }] }));
    expect(existsSync(join(host, 'in'))).toBe(true);
    expect(existsSync('/x')).toBe(false);
  });

  it('kills the descendants on timeout and on abort', async () => {
    const script = `(sleep 2; touch ${host}/late) & sleep 30`;
    const mounts = [{ source: host, writable: true }];
    const timed = await run(request(script, { mounts, timeoutMs: 500 }));
    expect(timed.reason).toBe('timeout');
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 500);
    const aborted = await run(request(script, { mounts, signal: abort.signal }));
    expect(aborted.reason).toBe('aborted');
    await new Promise((done) => setTimeout(done, 2500));
    expect(existsSync(join(host, 'late'))).toBe(false);
  }, 30_000);

  it('kills a process that exceeds the memory limit', async () => {
    const exit = await run(
      request('exec /run/sandbox/node -e "const a=[];for(;;)a.push(Buffer.alloc(1e7,1))"'),
    );
    // Either the CLI reports the kill (137) or the whole scope dies with it.
    expect(exit.code === 137 || exit.signal === 'SIGKILL' || exit.signal === 'SIGTERM').toBe(true);
  });

  it('does not let the process count pass the limit', async () => {
    const exit = await run(
      request('i=0; while [ $i -lt 200 ]; do sleep 5 & i=$((i+1)); done; echo all', {
        timeoutMs: 20_000,
      }),
    );
    expect(exit.stdout).not.toContain('all');
  }, 30_000);
});

it('guards a protected path that is itself a symlink', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sbx-link-'));
  await mkdir(join(dir, 'data'));
  await symlink(join(dir, 'data'), join(dir, '.ssh'));
  const sandbox = new BwrapSandbox({
    limits: () => ({ memory: '256m', cpus: 1, pids: 64 }),
    protectedPaths: [{ path: join(dir, '.ssh') }],
    logger,
  });
  try {
    await expect(
      sandbox.start(request('true', { mounts: [{ source: join(dir, '.ssh') }] })),
    ).rejects.toThrow('refuses to mount');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
