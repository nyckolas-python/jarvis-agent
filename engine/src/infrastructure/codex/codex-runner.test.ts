import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunSpec } from '../../application/ports/agent-runner.js';
import type { SandboxExit, SandboxRequest } from '../../application/ports/process-sandbox.js';
import type { RunOutcome, SubscriptionLimits } from '../../domain/index.js';
import { CodexRunner } from './codex-runner.js';

interface Message {
  id?: number;
  method?: string;
  params?: {
    input?: { text: string }[];
    dynamicTools?: { name: string }[];
    threadId?: string;
    [key: string]: unknown;
  };
  result?: { success?: boolean; decision?: string; [key: string]: unknown };
}

/** A fake app-server: `turn` plays each turn and may ask the client things. */
function fakeCodex(turn: (fake: Fake, input: string) => Promise<void>) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const answers = new Map<number, (m: Message) => void>();
  let exit: (e: SandboxExit) => void = () => {};
  const done = new Promise<SandboxExit>((resolve) => (exit = resolve));
  const end = () => exit({ code: 0, signal: null, reason: 'exited', refused: [] });
  let asked = 100;
  let turns = 0;
  const send = (m: Message) => void stdout.write(`${JSON.stringify(m)}\n`);
  const fake = {
    calls: [] as Message[],
    notify: (method: string, params: object) => send({ method, params } as Message),
    ask: (method: string, params: object) =>
      new Promise<Message>((resolve) => {
        const id = asked++;
        answers.set(id, resolve);
        send({ id, method, params } as Message);
      }),
    complete: (status = 'completed', error?: object) =>
      send({ method: 'turn/completed', params: { turn: { id: `u${turns}`, status, error } } }),
    process: { stdin, stdout, stderr: new PassThrough(), done, kill: end },
  };
  createInterface({ input: stdin }).on('line', (line) => {
    const m = JSON.parse(line) as Message;
    if (m.method === undefined) return answers.get(m.id!)?.(m);
    fake.calls.push(m);
    if (m.id === undefined) return;
    const result =
      m.method === 'account/rateLimits/read'
        ? {
            rateLimits: {
              limitId: 'codex',
              primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_800_000_000 },
            },
          }
        : {
            thread: { id: 'th-1' },
            turn: { id: `u${m.method === 'turn/start' ? ++turns : turns}` },
          };
    send({ id: m.id!, result } as Message);
    if (m.method === 'turn/start') void turn(fake, m.params!.input![0]!.text);
  });
  stdin.on('end', end);
  return fake;
}
type Fake = ReturnType<typeof fakeCodex>;

describe('CodexRunner', () => {
  let root: string;
  beforeEach(async () => (root = await mkdtemp(join(tmpdir(), 'cxr-'))));
  afterEach(() => rm(root, { recursive: true, force: true }));

  async function run(
    turn: (fake: Fake) => Promise<void>,
    spec: Partial<RunSpec> = {},
    started: (handle: { send(text: string): void }) => void = () => {},
  ) {
    const fake = fakeCodex(turn);
    const toolCalls: [string, unknown][] = [];
    const limits: SubscriptionLimits[] = [];
    const commits: unknown[] = [];
    let request: SandboxRequest | undefined;
    let session = '';
    const runner = new CodexRunner({
      sandbox: {
        availability: async () => ({ available: true }),
        start: async (r) => {
          request = r;
          return { status: 'ok', process: fake.process };
        },
      },
      toolServer: () => ({ command: 'x', args: [], env: { JARVIS_RUN_TOKEN: 'run-token' } }),
      paths: () => ({ sessionsDir: join(root, 'sessions') }),
      instructions: async () => 'rules',
      skillDirs: [],
      timeoutMs: () => 1000,
      baseBranch: 'main',
      env: {},
      now: () => '2027-01-02T00:00:00.000Z',
      connectTools: async () => ({
        list: async () =>
          ['approve', 'report_stage', 'task_stats'].map((name) => ({ name, inputSchema: {} })),
        call: async (name, args) => {
          toolCalls.push([name, args]);
          return { text: JSON.stringify({ behavior: 'deny' }), isError: false };
        },
        close: async () => {},
      }),
      commit: async (r) => {
        commits.push(r);
        return { ok: true, sha: 'abc' };
      },
    });
    const outcome = await new Promise<RunOutcome>((resolve) => {
      const handle = runner.start(
        {
          runId: 'r1',
          role: 'worker',
          cwd: root,
          firstMessage: 'go',
          model: '',
          maxTurns: 1,
          runToken: 'run-token',
          keepStdinOpen: true,
          taskId: 'T-1',
          threadId: 't',
          sessionId: 's',
          ...spec,
        },
        {
          event: async () => {},
          session: async (id) => void (session = id),
          usage: async () => {},
          subscriptionLimits: async (l) => void limits.push(l),
          exit: async (o) => resolve(o),
        },
      );
      started(handle);
    });
    const called = (method: string) => fake.calls.find((m) => m.method === method);
    return { outcome, called, toolCalls, limits, commits, request, session };
  }

  it('starts a thread with the engine tools and keeps the token out of the sandbox', async () => {
    const got = await run(async (fake) => fake.complete());
    expect(got.outcome).toMatchObject({ type: 'result', subtype: 'success', turns: 1 });
    expect(got.session).toBe('th-1');
    const tools = got.called('thread/start')?.params?.dynamicTools;
    expect(tools?.map((t) => t.name)).toEqual(['report_stage', 'commit']);
    expect(JSON.stringify(got.request)).not.toContain('run-token');
  });

  it('steers a running turn with a message from the owner', async () => {
    let handle: { send(text: string): void } | undefined;
    const got = await run(
      async (fake) => {
        handle?.send('also this');
        await new Promise((resolve) => setTimeout(resolve, 10));
        fake.complete();
      },
      {},
      (h) => (handle = h),
    );
    expect(got.called('turn/steer')?.params?.input?.[0]?.text).toBe('also this');
  });

  it('resumes the earlier session', async () => {
    const got = await run(async (fake) => fake.complete(), { resumeSessionId: 'th-0' });
    expect(got.called('thread/resume')?.params?.threadId).toBe('th-0');
    expect(got.called('thread/start')).toBeUndefined();
  });

  it('relays tool calls and commits on the engine side', async () => {
    const replies: Message[] = [];
    const got = await run(async (fake) => {
      for (const [tool, args] of [
        ['report_stage', { stage: 'x' }],
        ['commit', { message: 'feat: y' }],
        ['task_stats', {}],
      ] as const) {
        replies.push(await fake.ask('item/tool/call', { tool, arguments: args }));
      }
      fake.complete();
    });
    expect(got.toolCalls).toEqual([['report_stage', { stage: 'x' }]]);
    expect(got.commits).toMatchObject([{ taskId: 'T-1', message: 'feat: y' }]);
    expect(replies.map((r) => r.result?.success)).toEqual([true, true, false]);
  });

  it('applies deny rules, accepts inner changes, asks otherwise and declines the unknown', async () => {
    const replies: Message[] = [];
    const got = await run(async (fake) => {
      const command = (c: string) =>
        fake.ask('item/commandExecution/requestApproval', { itemId: 'c', command: c });
      const change = async (id: string, path?: string) => {
        if (path !== undefined) {
          const item = { id, type: 'fileChange', changes: [{ path }] };
          fake.notify('item/started', { item });
        }
        return fake.ask('item/fileChange/requestApproval', { itemId: id });
      };
      replies.push(await command("bash -lc 'git push origin x'"));
      replies.push(await command('npm test'));
      replies.push(await change('a', join(root, 'a.ts')));
      replies.push(await change('b', '/etc/hosts'));
      replies.push(await change('c'));
      replies.push(await change('d', '.git/config'));
      replies.push(await fake.ask('item/permissions/requestApproval', {}));
      replies.push(await fake.ask('item/tool/requestUserInput', {}));
      fake.complete();
    });
    expect(replies.map((r) => r.result?.decision ?? 'error')).toEqual([
      'decline',
      'decline',
      'accept',
      'decline',
      'decline',
      'decline',
      'decline',
      'error',
    ]);
    // The command, the outer path and the change without paths got a card.
    expect(got.toolCalls.map(([name]) => name)).toEqual(['approve', 'approve', 'approve']);
  });

  it('ends as rate limited with the reset time and ignores other limits', async () => {
    const got = await run(async (fake) => {
      fake.notify('account/rateLimits/updated', {
        rateLimits: { limitId: 'premium', rateLimitReachedType: 'x' },
      });
      fake.complete('failed', { message: 'no', codexErrorInfo: 'usageLimitExceeded' });
    });
    expect(got.outcome).toEqual({
      type: 'rate_limited',
      message: 'codex usage limit reached; resets at 2027-01-15T08:00:00.000Z',
    });
    expect(got.limits).toHaveLength(1);
    expect(got.limits[0]?.fiveHour?.utilization).toBe(1);
  });
});
