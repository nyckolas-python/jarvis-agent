import { mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { CheckRunner, CheckRunSpec } from '../../application/ports/check-runner.js';
import type { ProcessSandbox } from '../../application/ports/process-sandbox.js';
import { SandboxCheckRunner } from './sandbox-check-runner.js';

const spec = (sandboxed: boolean): CheckRunSpec => ({
  cwd: '/nowhere',
  commands: ['pnpm test'],
  timeoutMs: 1000,
  signal: new AbortController().signal,
  onProgress: () => {},
  logPath: '/tmp/jarvis-sandbox-check-test.log',
  sandboxed,
});

const build = () => {
  const host: CheckRunner = { run: vi.fn(async () => ({ results: [], unavailable: null })) };
  const sandbox: ProcessSandbox = {
    availability: async () => ({ available: true }),
    start: vi.fn(async () => ({ status: 'unavailable' as const, reason: 'no bwrap' })),
  };
  const runner = new SandboxCheckRunner({ host, sandbox, path: '/usr/bin', allowHosts: [] });
  return { runner, host, sandbox };
};

describe('SandboxCheckRunner', () => {
  it('never falls back to the host for a sandboxed run', async () => {
    const { runner, host } = build();

    const outcome = await runner.run(spec(true));

    expect(outcome.unavailable).toEqual({ command: 'pnpm test', detail: 'no bwrap' });
    expect(host.run).not.toHaveBeenCalled();
  });

  it('leaves other runs to the host', async () => {
    const { runner, host, sandbox } = build();

    await runner.run(spec(false));

    expect(host.run).toHaveBeenCalledOnce();
    expect(sandbox.start).not.toHaveBeenCalled();
  });

  it('does not write a check log through a planted link', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'check-log-'));
    const victim = join(dir, 'victim');
    const logPath = join(dir, 'checks.log');
    await writeFile(victim, 'untouched');
    await symlink(victim, logPath);
    const { host, sandbox } = build();
    sandbox.start = async () => ({
      status: 'ok',
      process: {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        done: Promise.resolve({ code: 0, signal: null, reason: 'exited', refused: [] }),
        kill: () => {},
      },
    });
    const runner = new SandboxCheckRunner({ host, sandbox, path: '/usr/bin', allowHosts: [] });

    await expect(runner.run({ ...spec(true), cwd: dir, logPath })).rejects.toThrow();

    expect(await readFile(victim, 'utf8')).toBe('untouched');
  });
});
