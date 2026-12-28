import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  ProcessSandbox,
  SandboxExit,
  SandboxRequest,
} from '../../application/ports/process-sandbox.js';
import type { SubscriptionLimits } from '../../domain/index.js';
import { AgyModelProvider, readAnswer } from './agy-model-provider.js';
import { TOKEN_FILE, type AgyLogin } from './agy-sandbox.js';

const answer = (more: object = {}) =>
  JSON.stringify({
    status: 'SUCCESS',
    structured_output: { findings: [] },
    usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 3 },
    ...more,
  });
const bucket = (window: string, left: number) => ({
  window,
  remaining_fraction: left,
  reset_time: '2027-01-01T00:00:00Z',
});

/** Answers `usage` and `--print` runs. */
class FakeSandbox implements ProcessSandbox {
  requests: SandboxRequest[] = [];
  gemini = 0.5;
  claude = 0.5;
  expired = false;
  renews = true;
  unavailable: string | null = null;
  printed = answer();

  availability = async () => ({ available: true }) as const;

  async start(request: SandboxRequest) {
    this.requests.push(request);
    if (this.unavailable !== null) {
      return { status: 'unavailable' as const, reason: this.unavailable };
    }
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const done = new Promise<SandboxExit>((resolve) => {
      stdin.on('finish', async () => {
        stdout.end(await this.reply(request));
        stderr.end();
        stdout.on('end', () => resolve({ code: 0, signal: null, reason: 'exited', refused: [] }));
      });
    });
    return {
      status: 'ok' as const,
      process: { stdin, stdout, stderr, done, kill: () => {} },
    };
  }

  private async reply(request: SandboxRequest): Promise<string> {
    if (request.args[0] !== 'usage') return this.printed;
    const directory = request.mounts.find((m) => m.writable)?.source;
    if (directory !== undefined) {
      if (!this.renews) return 'Please sign in';
      await writeFile(join(directory, 'new'), 'renewed');
      await rename(join(directory, 'new'), join(directory, TOKEN_FILE));
      this.expired = false;
    } else if (this.expired) return 'Please sign in';
    const groups = [
      { name: 'Gemini Models', buckets: [bucket('5h', this.gemini), bucket('weekly', 1)] },
      { name: 'Claude and GPT models', buckets: [bucket('5h', this.claude)] },
    ];
    return JSON.stringify({ command: { data: { groups } } });
  }
}

let dir: string;
let repo: string;
let login: AgyLogin;
let sandbox: FakeSandbox;
let saved: SubscriptionLimits[];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'agy-test-'));
  repo = join(dir, 'repo');
  execFileSync('git', ['init', '--quiet', repo]);
  const git = ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t'];
  execFileSync('git', [...git, 'commit', '--quiet', '--allow-empty', '-m', 'a']);
  login = { token: join(dir, TOKEN_FILE), marker: join(dir, 'marker') };
  await writeFile(login.marker, '');
});
afterAll(() => rm(dir, { recursive: true, force: true }));
beforeEach(async () => {
  await writeFile(login.token, 'old');
  sandbox = new FakeSandbox();
  saved = [];
});

const provider = (with_: AgyLogin = login) =>
  new AgyModelProvider({
    sandbox,
    login: with_,
    saveLimits: async (limits) => void saved.push(limits),
    redact: (text) => text,
    now: () => '2026-12-28T00:00:00Z',
  });
const request = () => ({ cwd: repo, prompt: 'review', jsonSchema: {}, timeoutMs: 1000 });

describe('agy review run', () => {
  it('mounts the copy and the two login files read-only', async () => {
    const result = await provider().run(request());

    expect(result).toEqual({
      status: 'ok',
      output: { findings: [] },
      tokens: { input: 10, output: 2, cacheRead: 3, cacheWrite: 0 },
    });
    const [run] = sandbox.requests;
    expect(run?.mounts.some((m) => m.writable)).toBe(false);
    expect(run?.mounts.slice(1).map((m) => m.source)).toEqual([login.token, login.marker]);
  });

  it('passes the prompt as a file outside the copy, never as an argument', async () => {
    await provider().run({ ...request(), prompt: 'secret code' });

    const [run] = sandbox.requests;
    const scratch = run?.mounts[0]?.source ?? '';
    expect(run?.args[1]).toContain(join(scratch, 'review-request.md'));
    expect(run?.args.join(' ')).not.toContain('secret code');
    expect(run?.args.slice(-2)).toEqual(['--add-dir', scratch]);
  });

  it('starts nothing without a login', async () => {
    const result = await provider({ ...login, token: join(dir, 'none') }).run(request());

    expect(result.status).toBe('not_logged_in');
    expect(sandbox.requests).toEqual([]);
  });

  it('reports an unavailable sandbox', async () => {
    sandbox.unavailable = 'no bwrap';

    expect(await provider().run(request())).toMatchObject({
      status: 'unavailable',
      detail: 'no bwrap',
    });
  });

  it('never passes an answer that is not clean', () => {
    const status = (more: object) => readAnswer(answer(more), '').status;
    expect(status({ denied_actions: [{ tool: 'shell' }] })).toBe('malformed');
    expect(status({ structured_output: undefined })).toBe('malformed');
    expect(status({ status: 'ERROR', error: 'unknown model' })).toBe('unavailable');
    expect(status({ status: 'ERROR', error: 'RESOURCE_EXHAUSTED: quota' })).toBe('quota');
    expect(readAnswer('', 'boom').status).toBe('unavailable');
  });

  it('removes token-like strings from the answer and from errors', () => {
    const token = `ya29.${'a'.repeat(20)}`;
    const refresh = `1//0${'b'.repeat(30)}`;
    const ok = readAnswer(answer({ structured_output: { text: `${token} ${refresh}` } }), '');
    const failed = readAnswer('', `failed for ${token}`);

    expect(JSON.stringify([ok, failed])).not.toMatch(/ya29\.a|1\/\/0b/);
  });
});

describe('agy quota and login', () => {
  it('blocks on the used up window of the model group only', async () => {
    sandbox.claude = 0;

    expect(await provider().checkQuota(undefined, 'Gemini Neon (Low)')).toBeNull();
    expect(await provider().checkQuota(undefined, 'Claude Opus')).toMatchObject({
      status: 'quota',
      resetsAt: '2027-01-01T00:00:00.000Z',
    });
    expect(saved[0]?.fiveHour?.utilization).toBe(0.5);
    expect(sandbox.requests.every((r) => r.args[0] === 'usage')).toBe(true);
  });

  it('renews an expired token without the repository', async () => {
    sandbox.expired = true;

    expect(await provider().checkQuota()).toBeNull();
    expect(await readFile(login.token, 'utf8')).toBe('renewed');
    const renewal = sandbox.requests.find((r) => r.mounts.some((m) => m.writable));
    expect(renewal?.args[0]).toBe('usage');
    expect(renewal?.mounts.map((m) => m.source)).not.toContain(login.token);
    expect((await readdir(dir)).filter((name) => name.includes('.new-'))).toEqual([]);
  });

  it('leaves the token unchanged when the renewal fails', async () => {
    sandbox.expired = true;
    sandbox.renews = false;

    expect(await provider().checkQuota()).toMatchObject({ status: 'not_logged_in' });
    expect(await readFile(login.token, 'utf8')).toBe('old');
  });
});
