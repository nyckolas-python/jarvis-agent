import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { ProcessSandbox, SandboxRequest } from '../../application/ports/process-sandbox.js';
import { AgyAccount } from '../agy/agy-account.js';
import { CodexAccount } from '../codex/codex-account.js';
import {
  createConnectionChecks,
  type ConnectionChecksOptions,
} from './create-connection-checks.js';
import type { Exec } from './exec.js';

/** A sandbox that answers every command with a version and records what it was asked to run. */
function recordingSandbox() {
  const requests: SandboxRequest[] = [];
  const sandbox: ProcessSandbox = {
    availability: async () => ({ available: true }),
    start: async (request) => {
      requests.push(request);
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stdout.end(`${request.command} 9.9.9\n`);
      stderr.end();
      return {
        status: 'ok',
        process: {
          stdin: new PassThrough(),
          stdout,
          stderr,
          done: new Promise((resolve) =>
            stdout.on('end', () =>
              resolve({ code: 0, signal: null, reason: 'exited', refused: [] }),
            ),
          ),
          kill: () => {},
        },
      };
    },
  };
  return { sandbox, requests };
}

describe('executor CLI cards (ADR-0039)', () => {
  it('never starts codex or agy on the host, and gives their version no login and no host', async () => {
    const { sandbox, requests } = recordingSandbox();
    const codex = new CodexAccount(sandbox, '/login/auth.json');
    const agy = new AgyAccount(sandbox, { token: '/login/token', marker: '/login/marker' });
    const exec = vi.fn<Exec>(async () => ({ exitCode: 0, stdout: '0.0.0\n' }));
    const checks = createConnectionChecks({
      config: {
        current: () => ({ engine: { claudeBinary: 'claude' }, connectors: { claudeAi: [] } }),
      },
      env: {},
      github: null,
      clock: { now: () => new Date(0) },
      exec,
      codex: {
        unavailable: async () => null,
        hasLogin: async () => false,
        version: (signal: AbortSignal) => codex.version(signal),
        account: async () => ({ status: 'error' }),
      },
      agy: {
        unavailable: async () => null,
        hasLogin: async () => false,
        version: (signal: AbortSignal) => agy.version(signal),
        usage: async () => ({ status: 'error', expired: false }),
      },
    } as unknown as ConnectionChecksOptions);

    const found = await Promise.all([checks.check('codex'), checks.check('agy')]);

    const hostCommands = exec.mock.calls.map(([file]) => file);
    expect(hostCommands).not.toContain('codex');
    expect(hostCommands).not.toContain('agy');
    expect(requests.map(({ command }) => command).sort()).toEqual(['agy', 'codex']);
    for (const request of requests) {
      expect(request).toMatchObject({ args: ['--version'], mounts: [], allowHosts: [] });
    }
    expect(JSON.stringify(found)).toContain('codex 9.9.9');
  });
});
