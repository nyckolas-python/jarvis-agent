import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TokenUsage } from '@jarvis/shared';
import type {
  AgentRunner,
  RunEventBody,
  RunHandle,
  RunListener,
  RunSpec,
} from '../../application/ports/agent-runner.js';
import type { ProcessSandbox, SandboxProcess } from '../../application/ports/process-sandbox.js';
import type { RunOutcome } from '../../domain/index.js';
import {
  connectToolServer,
  type BridgedTool,
  type ToolBridge,
  type ToolServer,
} from '../codex/tool-bridge.js';
import { commitWorktree } from '../git/commit-worktree.js';
import { scrub, scrubDeep } from '../sandbox/scrub.js';
import { AcpClient, record, type Message } from './acp-client.js';
import {
  AgyAccount,
  isLoginError,
  readAllLimits,
  readLimits,
  type AgyLimits,
} from './agy-account.js';
import {
  executorRequest,
  SOCKET_NAME,
  tokenCopy,
  TOOL_BRIDGE,
  VERIFIED_AGY_VERSIONS,
} from './agy-executor-sandbox.js';
import { describeCall, judgeToolCall, TOOL_SERVER } from './agy-policy.js';
import { defaultLogin, LOGIN_EXPIRED, QUOTA, type AgyLogin } from './agy-sandbox.js';
import { serveTools } from './agy-tool-server.js';

export interface AgyRunnerOptions {
  readonly sandbox: ProcessSandbox;
  /** The Jarvis MCP server with this run's identity. */
  toolServer(spec: RunSpec): ToolServer;
  paths(spec: RunSpec): { readonly artifactsDir?: string; readonly stateDir: string };
  /** The worker's rules: they open a new session. */
  instructions(spec: RunSpec): Promise<string>;
  /** Skill folders agy may read. */
  readonly skillDirs: readonly string[];
  timeoutMs(spec: RunSpec): number;
  /** The default base branch; a task's own comes with its spec. */
  readonly baseBranch: string;
  /** Where `PATH` and `HOME` of the engine's git come from. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly redact?: (text: string) => string;
  readonly now: () => string;
  readonly login?: AgyLogin;
  readonly account?: Pick<AgyAccount, 'usage' | 'renew'>;
  readonly connectTools?: (server: ToolServer) => Promise<ToolBridge>;
  readonly commit?: typeof commitWorktree;
}

/** The same tools the codex executor hides; agy gets no UI check either. */
const STATS_TOOLS = ['task_stats', 'period_stats', 'start_dev_server', 'stop_dev_server'];
const NOT_FOR_RESEARCH = [
  'start_dev_server',
  'stop_dev_server',
  'submit_spec_for_approval',
  'propose_checks',
  'open_pr',
  'pr_status',
  'comment_on_pr',
];
export const LOGIN_FAILED = 'agy has no valid login; run `agy login` on the engine machine';
const EXIT_GRACE_MS = 2000;

const COMMIT_TOOL: BridgedTool = {
  name: 'commit',
  description:
    'Commit every change of the worktree on the task branch. The git directory is read-only for you: this is the only way to commit. Returns {"ok": true, "sha"} or {"ok": false, "reason"}.',
  inputSchema: {
    type: 'object',
    properties: { message: { type: 'string', description: 'Conventional commit message' } },
    required: ['message'],
    additionalProperties: false,
  },
};

const NOTES = `## This run
- You run in a sandbox. Never run \`git commit\` or \`git push\`: commit with the \`commit\` tool of the \`${TOOL_SERVER}\` MCP server.
- There are no subagents: do every part of the work yourself; the review gate is \`run_review\`.
- Skills are plain files: read the \`SKILL.md\` of a skill before the step that uses it.
- A tool named \`mcp__jarvis__x\` in these rules is the tool \`x\` of that server.
- The folders \`.agents\`, \`.agent\`, \`_agents\` and \`.gemini\` are hidden from you and look empty; never edit or delete them.`;

const LOST =
  'Your earlier session is lost. Read context.md, spec.md, plan.md, tasks.md and decisions.md in artifactsDir and `git log` before anything else.\n\n';

/** Opens text an earlier run held: agy may have taken it before the run broke. */
export const REPEATED =
  '[Repeated: an earlier run held this and agy never confirmed it. You may have received it already; do not do the same work twice.]';
/** Session updates that show agy is working on the prompt. */
const ACTIVITY = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
]);

const count = (value: unknown): number => (typeof value === 'number' ? value : 0);
const usageOf = (said: Message): TokenUsage => ({
  input: count(said['inputTokens']),
  output: count(said['outputTokens']),
  cacheRead: count(said['cachedReadTokens']),
  cacheWrite: count(said['cachedWriteTokens']),
});
const plus = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
});

/** ADR-0039: one `agy acp` per run, inside the sandbox. */
export class AgyRunner implements AgentRunner {
  private readonly login: AgyLogin;
  private readonly account: Pick<AgyAccount, 'usage' | 'renew'>;

  constructor(private readonly options: AgyRunnerOptions) {
    this.login = options.login ?? defaultLogin();
    this.account = options.account ?? new AgyAccount(options.sandbox, this.login);
  }

  start(spec: RunSpec, listener: RunListener): RunHandle {
    return new Execution(this.options, this.login, this.account, spec, listener);
  }
}

class Execution implements RunHandle {
  private child: SandboxProcess | undefined;
  private client: AcpClient | undefined;
  private bridge: ToolBridge | undefined;
  private server: { close(): Promise<void> } | undefined;
  private tools: readonly BridgedTool[] = [];
  private scratch: string | undefined;
  private stateDir: string | undefined;
  private sessionId: string | undefined;
  private outcome: RunOutcome | undefined;
  private stopRequested = false;
  private settled = false;
  /** Only updates of a prompt in progress count: opening a session may replay old ones. */
  private prompting = false;
  private turns = 0;
  /** Finished tool calls: the scheduler reads one turn as "did no work". */
  private steps = 0;
  private message = { id: '', text: '' };
  private lastMessage = '';
  private usage: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private turnUsage: TokenUsage | undefined;
  private stderrTail = '';
  private readonly queued: string[] = [];
  /** Owner input agy has not confirmed yet: kept for the next run if this one ends first. */
  private held: string[] = [];
  /** Writes of the unsent file, in order. */
  private writes: Promise<void> = Promise.resolve();
  /** Set once this run will send no further prompt, before its outcome is known. */
  private closing = false;
  private readonly shown = new Set<string>();
  private chain: Promise<void> = Promise.resolve();
  private readonly finished: Promise<void>;
  private resolveFinished: () => void = () => {};

  constructor(
    private readonly options: AgyRunnerOptions,
    private readonly login: AgyLogin,
    private readonly account: Pick<AgyAccount, 'usage' | 'renew'>,
    private readonly spec: RunSpec,
    private readonly listener: RunListener,
  ) {
    this.finished = new Promise((resolve) => {
      this.resolveFinished = resolve;
    });
    void this.launch().catch((error: Error) => {
      const said = this.clean(error.message);
      if (this.child === undefined) return this.fail(`Cannot start agy: ${said}`);
      if (this.outcome === undefined) void this.broke(said);
    });
  }

  /** ACP cannot steer a turn: what arrives during one is the next prompt. */
  send(text: string): boolean {
    // A run that is ending takes nothing: the message has to stay queued for the next one.
    if (this.settled || this.closing || this.stopRequested || this.outcome !== undefined)
      return false;
    this.queued.push(text);
    this.persist();
    return true;
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    this.child?.kill();
    await this.finished;
  }

  private async launch(): Promise<void> {
    const { options, spec } = this;
    const earlier = (await readFile(this.unsentFile(), 'utf8').catch(() => '')).trim();
    this.held = [...(earlier === '' ? [] : [earlier]), spec.firstMessage];
    this.persist();
    // Costs no tokens; it also renews an old token before a copy of it goes into the sandbox.
    let reply = await this.account.usage();
    if (isLoginError(reply)) {
      if (!(await this.account.renew())) return this.fail(LOGIN_FAILED);
      reply = await this.account.usage();
      if (isLoginError(reply)) return this.fail(LOGIN_FAILED);
    }
    // The report alone stops nothing: it has said "used up" while requests still passed.
    if (reply.status === 'ok') this.limitsOf(reply.result);
    if (this.stopRequested) return this.finish({ type: 'stopped' });

    this.scratch = await mkdtemp(join(tmpdir(), 'agy-run-'));
    const socketDir = join(this.scratch, 'mcp');
    await mkdir(socketDir);
    this.bridge = await (options.connectTools ?? connectToolServer)(options.toolServer(spec));
    const hidden = spec.taskKind === 'research' ? NOT_FOR_RESEARCH : STATS_TOOLS;
    this.tools = (await this.bridge.list()).filter(
      ({ name }) => name !== 'approve' && !hidden.includes(name),
    );
    if (spec.taskKind !== 'research') this.tools = [...this.tools, COMMIT_TOOL];
    this.server = await serveTools(join(socketDir, SOCKET_NAME), {
      tools: () => this.tools,
      call: (name, args) => this.callTool(name, args),
    });
    const paths = options.paths(spec);
    this.stateDir = paths.stateDir;
    const request = await executorRequest({
      cwd: spec.cwd,
      readOnlyWorktree: spec.taskKind === 'research',
      ...paths,
      scratchDir: this.scratch,
      socketDir,
      skillDirs: options.skillDirs,
      login: this.login,
      timeoutMs: options.timeoutMs(spec),
    });
    const launch = await options.sandbox.start(request);
    if (launch.status !== 'ok') return this.fail(`Cannot start agy: ${launch.reason}`);
    const child = launch.process;
    this.child = child;
    const client = new AcpClient(child.stdin, child.stdout, {
      notification: (method, params) => this.notified(method, params),
      request: (method, params) => this.asked(method, params),
    });
    this.client = client;
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-4096);
    });
    void child.done.then((exit) => {
      this.closing = true;
      client.close();
      if (this.stopRequested) return this.finish({ type: 'stopped' });
      if (this.outcome !== undefined) return this.finish(this.outcome);
      const how =
        exit.reason === 'timeout'
          ? 'ran out of time'
          : `exited with code ${exit.code ?? 'unknown'} before the turn ended`;
      const tail = this.clean(this.stderrTail.trim());
      // A run that ran out of time says nothing about the login or the quota.
      if (exit.reason !== 'timeout') {
        if (LOGIN_EXPIRED.test(tail)) return this.fail(LOGIN_FAILED, exit.code);
        if (QUOTA.test(tail)) {
          return this.readUsage().then((limits) => this.finish(this.limited(limits?.resetsAt)));
        }
      }
      return this.fail(`agy ${how}${tail ? `: ${tail}` : ''}`, exit.code);
    });
    if (this.stopRequested) return child.kill();

    const hello = await client.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const version = String(record(hello['agentInfo'])['version']);
    if (!VERIFIED_AGY_VERSIONS.includes(version)) {
      return this.end(this.failure(`agy ${version} is not a verified version`));
    }
    const preface = await this.openSession(client);
    if (spec.model !== '') {
      await client.call('session/set_model', { sessionId: this.sessionId, modelId: spec.model });
    }
    const late = this.queued.splice(0);
    this.held.push(...late);
    const first =
      earlier === '' ? spec.firstMessage : `${REPEATED}\n${earlier}\n\n${spec.firstMessage}`;
    await this.prompt([preface + first, ...late].join('\n\n'));
  }

  private promptQueued(): Promise<void> {
    this.held = this.queued.splice(0);
    this.persist();
    return this.prompt(this.held.join('\n\n'));
  }

  /** Opens or resumes the session; returns what has to open its first prompt. */
  private async openSession(client: AcpClient): Promise<string> {
    const { options, spec } = this;
    const params = {
      cwd: spec.cwd,
      mcpServers: [{ name: TOOL_SERVER, ...TOOL_BRIDGE, env: [] }],
    };
    let lost = '';
    if (spec.resumeSessionId !== undefined) {
      const sessionId = spec.resumeSessionId;
      try {
        await client.call('session/resume', { ...params, sessionId });
        this.useSession(sessionId);
        return '';
      } catch (error) {
        // The session files are gone, or the id is another executor's: start over.
        const message = `the earlier agy session cannot be resumed: ${(error as Error).message}`;
        this.emit({ kind: 'system', payload: { subtype: 'session_lost', message } });
        lost = LOST;
      }
    }
    const opened = await client.call('session/new', params);
    this.useSession(String(opened['sessionId']));
    const skills = options.skillDirs.map((dir) => `- ${dir}/<name>/SKILL.md`).join('\n');
    return `${[
      await options.instructions(spec),
      NOTES,
      ...(skills === '' ? [] : [`Read a skill's file when a rule names it:\n${skills}`]),
    ].join('\n\n')}\n\n${lost}`;
  }

  private useSession(sessionId: string): void {
    this.sessionId = sessionId;
    this.enqueue(() => this.listener.session(sessionId));
  }

  private async prompt(text: string): Promise<void> {
    this.turns += 1;
    this.turnUsage = undefined;
    this.prompting = true;
    const reply = await this.client!.call('session/prompt', {
      sessionId: this.sessionId,
      prompt: [{ type: 'text', text }],
    });
    this.prompting = false;
    this.flushMessage();
    this.addUsage(record(reply['usage']));
    // The session has the input now.
    this.confirm();
    this.usage = plus(this.usage, this.turnUsage ?? usageOf({}));
    if (this.outcome !== undefined) return;
    const why = String(reply['stopReason']);
    if (why !== 'end_turn') return this.broke(`the turn ended with ${why}`);
    if (this.queued.length > 0) return this.promptQueued();
    await this.readUsage();
    if (this.outcome !== undefined) return;
    // Reading the usage takes seconds; what the owner wrote meanwhile is the next prompt.
    if (this.queued.length > 0) return this.promptQueued();
    this.end({
      type: 'result',
      subtype: 'success',
      ...(this.lastMessage === '' ? {} : { message: this.clean(this.lastMessage) }),
      ...this.totals(),
    });
  }

  private limitsOf(result: unknown): AgyLimits | null {
    for (const limits of readAllLimits(result, this.options.now())) {
      this.enqueue(() => this.listener.subscriptionLimits(limits));
    }
    return readLimits(result, this.spec.model, this.options.now());
  }

  private async readUsage(): Promise<AgyLimits | null> {
    const reply = await this.account.usage().catch(() => null);
    return reply?.status === 'ok' ? this.limitsOf(reply.result) : null;
  }

  private limited(resetsAt: string | undefined): RunOutcome {
    const when = resetsAt === undefined ? '' : `; resets at ${resetsAt}`;
    return { type: 'rate_limited', message: `agy usage limit reached${when}` };
  }

  /** A turn that failed: an exhausted quota or a dead login is told apart. */
  private async broke(said: string): Promise<void> {
    this.closing = true;
    this.prompting = false;
    // A stopped or ended run reports nothing more.
    if (this.settled || this.stopRequested) return;
    this.flushMessage();
    if (LOGIN_EXPIRED.test(said)) return this.end(this.failure(LOGIN_FAILED));
    const limits = await this.readUsage();
    if (this.settled || this.stopRequested || this.outcome !== undefined) return;
    if (limits?.exhausted === true || QUOTA.test(said)) {
      return this.end(this.limited(limits?.resetsAt));
    }
    this.end(this.failure(`agy: ${said}`));
  }

  private notified(method: string, params: Message): void {
    if (method !== 'session/update' || !this.prompting) return;
    const update = record(params['update']);
    const kind = update['sessionUpdate'];
    if (ACTIVITY.has(String(kind))) this.confirm();
    if (kind === 'agent_message_chunk') {
      const id = String(update['messageId']);
      if (id !== this.message.id) this.flushMessage();
      this.message = {
        id,
        text: this.message.text + String(record(update['content'])['text'] ?? ''),
      };
    } else if (kind === 'tool_call') {
      this.flushMessage();
      this.showCall(update);
    } else if (kind === 'tool_call_update') {
      const status = update['status'];
      if (status !== 'completed' && status !== 'failed') return;
      this.showCall(update);
      this.steps += 1;
      const parts = Array.isArray(update['content']) ? update['content'] : [];
      const content = parts
        .map((part) => String(record(record(part)['content'])['text'] ?? ''))
        .join('\n');
      const toolUseId = String(update['toolCallId']);
      const isError = status === 'failed';
      this.emit({ kind: 'tool_result', payload: { toolUseId, content, isError } });
    } else if (kind === 'usage_update') {
      this.addUsage(record(record(record(update['_meta'])['antigravity'])['turnUsage']));
    }
  }

  private showCall(call: Message): void {
    const toolUseId = String(call['toolCallId']);
    if (this.shown.has(toolUseId)) return;
    this.shown.add(toolUseId);
    const { tool, input } = describeCall(call);
    this.emit({ kind: 'tool_use', payload: { toolUseId, name: tool, input: input as never } });
  }

  private flushMessage(): void {
    const { text } = this.message;
    this.message = { id: '', text: '' };
    if (text === '') return;
    this.lastMessage = text;
    this.emit({ kind: 'text', payload: { text } });
  }

  /** The numbers of a turn so far; the last report of a turn wins. */
  private addUsage(said: Message): void {
    if (said['totalTokens'] === undefined) return;
    const usage = usageOf(said);
    this.turnUsage = usage;
    const id = `agy-${this.spec.runId}-${this.turns}`;
    this.enqueue(() => this.listener.usage(id, usage));
  }

  private totals() {
    const model = this.spec.model === '' ? 'agy' : this.spec.model;
    return {
      costUsd: 0,
      turns: this.turns + this.steps,
      usage: this.usage,
      modelUsage: { [model]: { ...this.usage, costUsd: 0 } },
    };
  }

  private async asked(method: string, params: Message): Promise<unknown> {
    if (method !== 'session/request_permission') throw new Error(`${method} is not supported`);
    const call = record(params['toolCall']);
    const answer = (allow: boolean) => {
      const wanted = allow ? 'allow_once' : 'reject_once';
      const options = Array.isArray(params['options']) ? params['options'].map(record) : [];
      const optionId = options.find((option) => option['kind'] === wanted)?.['optionId'];
      return {
        outcome:
          optionId === undefined ? { outcome: 'cancelled' } : { outcome: 'selected', optionId },
      };
    };
    const { artifactsDir } = this.options.paths(this.spec);
    const judged = judgeToolCall(call, {
      cwd: this.spec.cwd,
      ...(artifactsDir === undefined ? {} : { artifactsDir }),
      readOnlyWorktree: this.spec.taskKind === 'research',
      readDirs: this.options.skillDirs,
      baseBranches: [this.options.baseBranch, this.spec.baseBranch ?? this.options.baseBranch],
      tools: this.tools.map(({ name }) => name),
    });
    if (judged.verdict !== 'ask') return answer(judged.verdict === 'accept');
    const allowed = await this.bridge!.call('approve', {
      tool_name: judged.tool,
      input: judged.input,
      tool_use_id: String(call['toolCallId']),
    })
      .then((reply) => !reply.isError && record(JSON.parse(reply.text))['behavior'] === 'allow')
      .catch(() => false);
    return answer(allowed);
  }

  private async callTool(name: string, args: unknown): Promise<{ text: string; isError: boolean }> {
    if (!this.tools.some((tool) => tool.name === name)) {
      return { text: 'unknown tool', isError: true };
    }
    try {
      if (name !== COMMIT_TOOL.name) return await this.bridge!.call(name, args);
      const message = record(args)['message'];
      if (typeof message !== 'string' || message.trim() === '') {
        return { text: 'a commit message is required', isError: true };
      }
      const result = await (this.options.commit ?? commitWorktree)({
        cwd: this.spec.cwd,
        taskId: this.spec.taskId ?? '',
        baseBranch: this.spec.baseBranch ?? this.options.baseBranch,
        message,
        env: this.options.env,
      });
      return { text: JSON.stringify(result), isError: !result.ok };
    } catch (error) {
      return { text: this.clean((error as Error).message), isError: true };
    }
  }

  private clean(text: string): string {
    return scrub((this.options.redact ?? ((same: string) => same))(text));
  }

  private failure(message: string): RunOutcome {
    return { type: 'exit', code: null, message };
  }

  /** The run is over: let the process end, and make it if it does not. */
  private end(outcome: RunOutcome): void {
    this.outcome = outcome;
    if (outcome.type === 'exit') {
      this.emit({ kind: 'error', payload: { message: outcome.message ?? 'agy failed' } });
    }
    this.child?.stdin.end();
    const timer = setTimeout(() => this.child?.kill(), EXIT_GRACE_MS);
    void this.finished.then(() => clearTimeout(timer));
  }

  private emit(body: RunEventBody): void {
    this.enqueue(() => this.listener.event(scrubDeep(body) as RunEventBody));
  }

  /** Listener calls run strictly in order and never throw into the stream. */
  private enqueue(task: () => Promise<void>): void {
    this.chain = this.chain.then(task).catch(() => {});
  }

  private fail(message: string, code: number | null = null): Promise<void> {
    this.emit({ kind: 'error', payload: { message } });
    return this.finish({ type: 'exit', code, message });
  }

  /** Beside the state folder, not in it: agy must not be able to plant a link the host writes through. */
  private unsentFile(): string {
    return `${this.options.paths(this.spec).stateDir}.unsent`;
  }

  private confirm(): void {
    if (this.held.length === 0) return;
    this.held = [];
    this.persist();
  }

  /** The file follows every change, so an engine that dies mid-run loses and repeats nothing. */
  private persist(): void {
    this.writes = this.writes.then(() => this.keepUnsent()).catch(() => {});
  }

  /**
   * The engine counts a run's input as delivered when the run starts. What agy never confirmed (no
   * quota, no login, a failed turn) is kept for the task's next run.
   */
  private async keepUnsent(): Promise<void> {
    const unsent = [...this.held, ...this.queued];
    const file = this.unsentFile();
    if (unsent.length === 0) return rm(file, { force: true });
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${unsent.join('\n\n')}\n`);
  }

  private async finish(outcome: RunOutcome): Promise<void> {
    if (this.settled) return;
    this.settled = true;
    await this.server?.close().catch(() => {});
    await this.bridge?.close().catch(() => {});
    // The token copy does not outlive the run.
    // agy can write its state folder: whatever it left at that path, the exit is still reported.
    const gone = (path: string) => rm(path, { recursive: true, force: true }).catch(() => {});
    if (this.stateDir !== undefined) await gone(tokenCopy(this.stateDir));
    if (this.scratch !== undefined) await gone(this.scratch);
    this.persist();
    await this.writes;
    this.enqueue(() => this.listener.exit(outcome));
    await this.chain;
    this.resolveFinished();
  }
}
