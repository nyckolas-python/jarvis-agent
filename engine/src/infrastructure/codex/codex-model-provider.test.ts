import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  ProcessSandbox,
  SandboxExit,
  SandboxRequest,
} from '../../application/ports/process-sandbox.js';
import type { SubscriptionLimits } from '../../domain/index.js';
import { CodexModelProvider, readEvents } from './codex-model-provider.js';
import { scrub } from './codex-sandbox.js';

const events = (...list: object[]) => list.map((e) => JSON.stringify(e)).join('\n');
const message = (text: string) => ({
  type: 'item.completed',
  item: { type: 'agent_message', text },
});
const command = (exitCode: number, output = '') => ({
  type: 'item.completed',
  item: { type: 'command_execution', exit_code: exitCode, aggregated_output: output },
});
const done = {
  type: 'turn.completed',
  usage: { input_tokens: 30, cached_input_tokens: 10, output_tokens: 5 },
};
const failed = (text: string) => ({ type: 'turn.failed', error: { message: text } });
const good = events(command(0), message('{"findings":[],"conclusions":[]}'), done);

/** Answers `exec` from a queue and `app-server` calls from a table. */
class FakeSandbox implements ProcessSandbox {
  readonly requests: SandboxRequest[] = [];
  readonly execOutputs: string[] = [];
  usedPercent = 1;
  expired = false;
  renews = true;
  unavailable: string | null = null;

  availability = async () => ({ available: true }) as const;

  async start(request: SandboxRequest) {
    this.requests.push(request);
    if (this.unavailable !== null) {
      return { status: 'unavailable' as const, reason: this.unavailable };
    }
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let finish: () => void = () => {};
    const exit = new Promise<SandboxExit>((resolve) => {
      finish = () => {
        stdout.end();
        resolve({ code: 0, signal: null, reason: 'exited', refused: [] });
      };
    });
    if (request.args[0] === 'app-server') {
      stdin.on('data', (data: Buffer) => {
        for (const line of data.toString().trim().split('\n')) {
          const sent = JSON.parse(line) as { id?: number; method: string };
          if (sent.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
          if (sent.id === 2)
            stdout.write(`${JSON.stringify({ id: 2, ...this.reply(sent.method) })}\n`);
        }
      });
    } else {
      stdin.on('finish', () => {
        stdout.write(`${this.execOutputs.shift() ?? good}\n`);
        setImmediate(finish);
      });
    }
    return {
      status: 'ok' as const,
      process: { stdin, stdout, stderr, done: exit, kill: () => finish() },
    };
  }

  private reply(method: string) {
    if (method === 'account/read') {
      this.expired = !this.renews;
      return { result: { account: this.renews ? { type: 'chatgpt' } : null } };
    }
    if (this.expired) return { error: { message: 'token expired' } };
    const primary = {
      usedPercent: this.usedPercent,
      windowDurationMins: 43_200,
      resetsAt: 1_800_000_000,
    };
    return { result: { rateLimits: { primary, secondary: null } } };
  }
}

describe('codex reviewer', () => {
  let dir: string;
  let authFile: string;
  let cwd: string;
  const saved: SubscriptionLimits[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codex-test-'));
    authFile = join(dir, 'auth.json');
    cwd = join(dir, 'tree');
    await writeFile(authFile, '{}');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
    git('init', '-q', cwd);
    git('-C', cwd, 'commit', '-q', '--allow-empty', '-m', 'x');
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const setup = (file = authFile) => {
    const sandbox = new FakeSandbox();
    const provider = new CodexModelProvider({
      sandbox,
      authFile: file,
      redact: (text) => text,
      now: () => '2026-12-28T00:00:00.000Z',
      saveLimits: async (limits) => void saved.push(limits),
    });
    const run = () => provider.run({ cwd, prompt: 'p', jsonSchema: {}, timeoutMs: 1000 });
    const writable = () =>
      sandbox.requests.map((r) => `${r.args[0]}:${r.mounts.some((m) => m.writable === true)}`);
    return { sandbox, provider, run, writable };
  };

  it('runs codex in the sandbox with a read-only login and two hosts', async () => {
    const { sandbox, run } = setup();

    expect(await run()).toEqual({
      status: 'ok',
      output: { findings: [], conclusions: [] },
      tokens: { input: 20, output: 5, cacheRead: 10, cacheWrite: 0 },
    });
    const [request] = sandbox.requests;
    expect(request?.allowHosts).toEqual(['chatgpt.com', 'auth.openai.com']);
    expect(request?.args).toContain('danger-full-access');
    expect(request?.args).not.toContain('project_doc_max_bytes=0');
    expect(request?.args).not.toContain('--model');
    expect(request?.mounts.map((m) => m.writable ?? false)).toEqual([false, false]);
    expect(request?.mounts[1]).toMatchObject({ source: authFile });
  });

  it('says unavailable, and starts nothing else, where the sandbox cannot run', async () => {
    const { sandbox, run } = setup();
    sandbox.unavailable = 'needs Linux';

    expect(await run()).toMatchObject({ status: 'unavailable', detail: 'needs Linux' });
    expect(sandbox.requests).toHaveLength(1);
  });

  it('reports a tree it cannot copy as unavailable', async () => {
    const { provider } = setup();
    const result = await provider.run({ cwd: dir, prompt: 'p', jsonSchema: {}, timeoutMs: 1000 });

    expect(result.status).toBe('unavailable');
  });

  it('renews an expired login in its own run and tries once more', async () => {
    const { sandbox, run, writable } = setup();
    sandbox.execOutputs.push(events(failed('401 Unauthorized')));

    expect(await run()).toMatchObject({ status: 'ok' });
    expect(writable()).toEqual(['exec:false', 'app-server:true', 'exec:false']);
  });

  it('asks the owner to log in when the renewal fails', async () => {
    const { sandbox, provider, run } = setup();
    sandbox.renews = false;
    sandbox.expired = true;
    sandbox.execOutputs.push(events(failed('refresh_token was revoked')));

    expect(await run()).toMatchObject({
      status: 'not_logged_in',
      detail: expect.stringContaining('codex login'),
    });
    expect(await provider.checkQuota()).toMatchObject({ status: 'not_logged_in' });
  });

  it('has no login without the file', async () => {
    const { sandbox, provider } = setup(join(dir, 'missing.json'));

    expect(await provider.checkQuota()).toMatchObject({ status: 'not_logged_in' });
    expect(sandbox.requests).toEqual([]);
  });

  it('reads the limits without a model and keeps them', async () => {
    const { sandbox, provider } = setup();
    saved.length = 0;

    expect(await provider.checkQuota()).toBeNull();
    sandbox.usedPercent = 100;
    expect(await provider.checkQuota()).toMatchObject({
      status: 'quota',
      resetsAt: '2027-01-15T08:00:00.000Z',
    });
    expect(saved.map((l) => l.thirtyDay?.utilization)).toEqual([0.01, 1]);
    expect(sandbox.requests.every((r) => r.args[0] === 'app-server')).toBe(true);
  });
});

describe('codex answers', () => {
  it.each([
    [
      'a command stopped by a sandbox',
      events(command(1, 'bwrap: no'), command(0), message('{}'), done),
    ],
    ['no command that could read', events(command(1), message('{}'), done)],
    ['a turn that did not end', events(message('{}'))],
    ['an unknown error', events(failed('boom'))],
  ])('is never ok with %s', (_, stdout) => {
    expect(readEvents(stdout, '').status).toBe('unavailable');
  });

  it('rejects an answer given without reading anything', () => {
    expect(readEvents(events(message('{}'), done), '').status).toBe('malformed');
  });

  it('does not take a sandbox word in a failed command output for a sandbox failure', () => {
    const output = 'const x = /landlock|seccomp/;\nmissing.ts: No such file';
    const stdout = events(command(0), command(1, output), message('{}'), done);
    expect(readEvents(stdout, '').status).toBe('ok');
  });

  it('tells a used up limit and an answer that is not JSON apart', () => {
    expect(readEvents(events(failed('You hit your usage limit')), '').status).toBe('quota');
    expect(readEvents(events(command(0), message('sure'), done), '').status).toBe('malformed');
  });

  it('removes what looks like a token and leaves hashes and paths', () => {
    const jwt = 'eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl';
    const opaque = `Ab1${'x'.repeat(60)}`;
    const kept = `${'a1'.repeat(20)} src/infrastructure/codex/codex-model-provider.ts`;
    expect(scrub(`${jwt} ${opaque} ${kept}`)).toBe(`[redacted] [redacted] ${kept}`);
    expect(
      readEvents(events(command(0), message(JSON.stringify({ a: jwt })), done), ''),
    ).toMatchObject({
      output: { a: '[redacted]' },
    });
  });
});
