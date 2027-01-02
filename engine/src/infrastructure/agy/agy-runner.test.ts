import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunEventBody, RunSpec } from '../../application/ports/agent-runner.js';
import type { SandboxExit, SandboxRequest } from '../../application/ports/process-sandbox.js';
import type { RunOutcome, SubscriptionLimits } from '../../domain/index.js';
import { AgyRunner, REPEATED } from './agy-runner.js';

interface Message {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: { outcome?: { outcome: string; optionId?: string }; [key: string]: unknown };
  error?: { code: number; message: string };
}

const options = [
  { optionId: 'allow', kind: 'allow_once' },
  { optionId: 'deny', kind: 'reject_once' },
];

/** A fake `agy acp`: `turn` plays each prompt and may ask the client things. */
function fakeAgy(turn: (fake: Fake, text: string) => Promise<Message | void>) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const answers = new Map<unknown, (m: Message) => void>();
  let exit: (e: SandboxExit) => void = () => {};
  const done = new Promise<SandboxExit>((resolve) => (exit = resolve));
  const end = () => exit({ code: 0, signal: null, reason: 'exited', refused: [] });
  let asked = 0;
  const send = (m: Message) => void stdout.write(`${JSON.stringify(m)}\n`);
  const fake = {
    calls: [] as Message[],
    resumable: true,
    version: '1.6.4',
    update: (update: object) => send({ method: 'session/update', params: { update } }),
    ask: (method: string, params: Record<string, unknown>) =>
      new Promise<Message>((resolve) => {
        const id = String(++asked);
        answers.set(id, resolve);
        send({ id, method, params });
      }),
    permit: (toolCall: object) => fake.ask('session/request_permission', { toolCall, options }),
    process: { stdin, stdout, stderr: new PassThrough(), done, kill: end },
  };
  createInterface({ input: stdin }).on('line', (line) => {
    const m = JSON.parse(line) as Message;
    if (m.method === undefined) return answers.get(m.id)?.(m);
    fake.calls.push(m);
    const reply = (result: Record<string, unknown>) => send({ id: m.id!, result });
    if (m.method === 'initialize') reply({ agentInfo: { version: fake.version } });
    else if (m.method === 'session/new') reply({ sessionId: 'new-1' });
    else if (m.method === 'session/resume' && !fake.resumable) {
      send({ id: m.id!, error: { code: -1, message: 'no such session' } });
    } else if (m.method !== 'session/prompt') reply({});
    else {
      const [part] = m.params!['prompt'] as { text: string }[];
      void turn(fake, part!.text).then((own) =>
        send({
          id: m.id!,
          ...(own ?? {
            result: {
              stopReason: 'end_turn',
              usage: { inputTokens: 5, outputTokens: 2, cachedReadTokens: 1, totalTokens: 8 },
            },
          }),
        }),
      );
    }
  });
  stdin.on('end', end);
  return fake;
}
type Fake = ReturnType<typeof fakeAgy>;

const usageReply = (left: number) => ({
  status: 'ok' as const,
  result: {
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { window: '5h', remaining_fraction: left, reset_time: '2027-01-02T05:00:00Z' },
            ],
          },
        ],
      },
    },
  },
});

interface ToolReply {
  tools: { name: string }[];
}

/** An MCP client on the socket the sandbox would mount. */
async function toolClient(request: SandboxRequest) {
  const dir = request.mounts.find((m) => m.target === '/run/sandbox/mcp')!.source;
  const socket = connect(join(dir, 'mcp.sock'));
  const waiting = new Map<number, (result: ToolReply) => void>();
  createInterface({ input: socket }).on('line', (line) => {
    const m = JSON.parse(line) as { id: number; result: ToolReply };
    waiting.get(m.id)?.(m.result);
  });
  let next = 0;
  const call = (method: string, params: object) =>
    new Promise<ToolReply>((resolve) => {
      waiting.set(++next, resolve);
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: next, method, params })}\n`);
    });
  await call('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'x', version: '0' },
  });
  return { call, close: () => socket.destroy() };
}

describe('AgyRunner', () => {
  let root: string;
  let cwd: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'agr-'));
    cwd = join(root, 'wt');
    await mkdir(cwd);
    await writeFile(join(root, 'token'), 't');
    await writeFile(join(root, 'marker'), '');
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  async function run(
    turn: (fake: Fake, text: string, request: SandboxRequest) => Promise<Message | void>,
    spec: Partial<RunSpec> = {},
    setup: { left?: number; prepare?: (fake: Fake) => void; onUsage?: () => void } = {},
    started: (handle: { send(text: string): unknown }) => void = () => {},
  ) {
    let request: SandboxRequest | undefined;
    const fake: Fake = fakeAgy((f, text) => turn(f, text, request!));
    setup.prepare?.(fake);
    const toolCalls: [string, unknown][] = [];
    const commits: unknown[] = [];
    const events: RunEventBody[] = [];
    const limits: SubscriptionLimits[] = [];
    let session = '';
    const runner = new AgyRunner({
      sandbox: {
        availability: async () => ({ available: true }),
        start: async (r) => {
          request = r;
          return { status: 'ok', process: fake.process };
        },
      },
      account: {
        usage: async () => {
          setup.onUsage?.();
          return usageReply(setup.left ?? 0.5);
        },
        renew: async () => true,
      },
      login: { token: join(root, 'token'), marker: join(root, 'marker') },
      toolServer: () => ({ command: 'x', args: [], env: {} }),
      paths: () => ({ stateDir: join(root, 'state') }),
      instructions: async () => 'rules',
      skillDirs: [],
      timeoutMs: () => 1000,
      baseBranch: 'main',
      env: {},
      now: () => '2027-01-02T00:00:00.000Z',
      connectTools: async () => ({
        list: async () =>
          ['approve', 'report_stage', 'task_stats'].map((name) => ({
            name,
            inputSchema: { type: 'object' },
          })),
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
          cwd,
          firstMessage: 'do it',
          model: 'gemini-x',
          maxTurns: 10,
          runToken: 'run-token',
          keepStdinOpen: true,
          threadId: 't',
          sessionId: 's',
          taskId: 'T-1',
          ...spec,
        },
        {
          event: async (e) => void events.push(e),
          session: async (id) => void (session = id),
          usage: async () => {},
          subscriptionLimits: async (l) => void limits.push(l),
          exit: async (o) => resolve(o),
        },
      );
      started(handle);
    });
    const prompts = fake.calls
      .filter((c) => c.method === 'session/prompt')
      .map((c) => (c.params!['prompt'] as { text: string }[])[0]!.text);
    return { outcome, fake, toolCalls, commits, events, limits, session, prompts, request };
  }

  it('opens a session with the rules and reports text, tools and usage', async () => {
    const got = await run(async (fake) => {
      const call = { toolCallId: 'c1', name: 'run_command', kind: 'execute' };
      fake.update({ sessionUpdate: 'tool_call', ...call, rawInput: { CommandLine: 'ls' } });
      fake.update({ sessionUpdate: 'tool_call_update', ...call, status: 'completed' });
      fake.update({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm',
        content: { text: 'DONE' },
      });
    });
    expect(got.session).toBe('new-1');
    expect(got.prompts[0]).toMatch(/^rules[\s\S]*do it$/);
    expect(got.fake.calls.find((c) => c.method === 'session/set_model')!.params).toMatchObject({
      modelId: 'gemini-x',
    });
    expect(got.events.map((e) => e.kind)).toEqual(['tool_use', 'tool_result', 'text']);
    expect(got.outcome).toMatchObject({
      type: 'result',
      subtype: 'success',
      message: 'DONE',
      turns: 2,
      usage: { input: 5, output: 2, cacheRead: 1, cacheWrite: 0 },
    });
    expect(got.limits.length).toBeGreaterThan(0);
    await expect(access(join(root, 'state', 'antigravity-oauth-token-unified'))).rejects.toThrow();
  });

  it('resumes the session and takes owner messages as the next prompt', async () => {
    let handle: { send(text: string): unknown } | undefined;
    const got = await run(
      async (_fake, text) => {
        if (text === 'do it') handle!.send('also this');
      },
      { resumeSessionId: 'old' },
      {},
      (h) => (handle = h),
    );
    expect(got.session).toBe('old');
    expect(got.prompts).toEqual(['do it', 'also this']);
  });

  it('does not lose a message written while the usage is read after the last turn', async () => {
    let handle: { send(text: string): unknown } | undefined;
    let reads = 0;
    const got = await run(
      async () => {},
      {},
      { onUsage: () => void (++reads === 2 && handle!.send('one more')) },
      (h) => (handle = h),
    );
    expect(got.prompts[1]).toBe('one more');
  });

  it('keeps the input of a run that had no quota for the next run', async () => {
    await run(async () => ({ error: { code: -32603, message: 'quota' } }), {}, { left: 0 });
    const got = await run(async () => {}, { firstMessage: 'go on' });
    expect(got.prompts[0]).toMatch(/do it[\s\S]*go on$/);
  });

  const broken = { error: { code: -32603, message: 'boom' } };

  it('keeps a mid-run message whose prompt failed and labels the resend', async () => {
    let handle: { send(text: string): unknown } | undefined;
    await run(
      async (_fake, text) => {
        if (text !== 'also this') return void handle!.send('also this');
        return broken;
      },
      {},
      {},
      (h) => (handle = h),
    );
    const got = await run(async () => {}, { firstMessage: 'go on', resumeSessionId: 'old' });
    expect(got.prompts[0]).toBe(`${REPEATED}\nalso this\n\ngo on`);
  });

  it('does not resend the first message once agy showed activity', async () => {
    await run(async (fake) => {
      fake.update({ sessionUpdate: 'agent_thought_chunk', content: { text: 'hm' } });
      return broken;
    });
    const got = await run(async () => {}, { firstMessage: 'go on', resumeSessionId: 'old' });
    expect(got.prompts).toEqual(['go on']);
  });

  it('keeps the unsent file current while the run works', async () => {
    const file = () => readFile(join(root, 'state.unsent'), 'utf8').catch(() => '');
    const seen: string[] = [];
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
    await run(async (fake) => {
      await settle();
      seen.push(await file());
      fake.update({ sessionUpdate: 'agent_thought_chunk', content: { text: 'hm' } });
      await settle();
      seen.push(await file());
    });
    expect(seen).toEqual(['do it\n', '']);
  });

  it('takes no message once the run is ending', async () => {
    let handle: { send(text: string): unknown } | undefined;
    await run(
      async () => {},
      {},
      {},
      (h) => (handle = h),
    );
    expect(handle!.send('late')).toBe(false);
  });

  it('starts over when the session is gone', async () => {
    const got = await run(
      async () => {},
      { resumeSessionId: 'old' },
      { prepare: (fake) => (fake.resumable = false) },
    );
    expect(got.session).toBe('new-1');
    expect(got.prompts[0]).toContain('Your earlier session is lost');
  });

  it('answers permission requests and declines unknown requests', async () => {
    const replies: Message[] = [];
    const got = await run(async (fake) => {
      const shell = (CommandLine: string) => ({
        toolCallId: CommandLine,
        name: 'run_command',
        kind: 'execute',
        rawInput: { CommandLine },
      });
      replies.push(await fake.permit(shell('git push')));
      replies.push(await fake.permit(shell('echo hi')));
      replies.push(
        await fake.permit({
          toolCallId: 'r',
          name: 'read_file',
          kind: 'read',
          rawInput: { Path: join(cwd, 'a') },
        }),
      );
      replies.push(await fake.ask('fs/write_text_file', {}));
    });
    expect(replies.slice(0, 3).map((r) => r.result!.outcome!.optionId)).toEqual([
      'deny',
      'deny',
      'allow',
    ]);
    expect(replies[3]!.error).toBeDefined();
    expect(got.toolCalls).toEqual([
      ['approve', { tool_name: 'Bash', input: { command: 'echo hi' }, tool_use_id: 'echo hi' }],
    ]);
  });

  it('serves the engine tools and commits itself', async () => {
    let names: string[] = [];
    const got = await run(async (_fake, _text, request) => {
      const client = await toolClient(request);
      names = (await client.call('tools/list', {})).tools.map((t) => t.name);
      await client.call('tools/call', { name: 'report_stage', arguments: { stage: 'x' } });
      await client.call('tools/call', { name: 'approve', arguments: {} });
      await client.call('tools/call', { name: 'commit', arguments: { message: 'feat: x' } });
      client.close();
    });
    expect(names).toEqual(['report_stage', 'commit']);
    expect(got.toolCalls).toEqual([['report_stage', { stage: 'x' }]]);
    expect(got.commits).toMatchObject([{ cwd, taskId: 'T-1', message: 'feat: x' }]);
  });

  it('sends the request although the usage report says the quota is used up', async () => {
    const got = await run(async () => {}, {}, { left: 0 });
    expect(got.prompts).toHaveLength(1);
    expect(got.outcome).toMatchObject({ type: 'result', subtype: 'success' });
  });

  it('names the reset time when the request fails and the quota is used up', async () => {
    const got = await run(async () => ({ error: { code: -1, message: 'no' } }), {}, { left: 0 });
    expect(got.outcome).toEqual({
      type: 'rate_limited',
      message: 'agy usage limit reached; resets at 2027-01-02T05:00:00.000Z',
    });
  });

  it('reads a quota error of a turn as a reached limit', async () => {
    const got = await run(async () => ({
      error: { code: -32603, message: 'RESOURCE_EXHAUSTED: quota' },
    }));
    expect(got.outcome).toMatchObject({ type: 'rate_limited' });
  });

  it('refuses an unverified version', async () => {
    const got = await run(async () => {}, {}, { prepare: (fake) => (fake.version = '9') });
    expect(got.outcome).toMatchObject({ type: 'exit', message: 'agy 9 is not a verified version' });
    expect(got.prompts).toEqual([]);
  });
});
