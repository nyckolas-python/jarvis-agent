import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { commitWorktree } from '../git/commit-worktree.js';
import { AppServer, record, type Message } from './app-server.js';
import { readLimits } from './codex-account.js';
import { executorRequest } from './codex-executor-sandbox.js';
import { deniedCommand, judgeChange } from './codex-policy.js';
import { defaultAuthFile, scrub, scrubDeep } from './codex-sandbox.js';
import {
  connectToolServer,
  type BridgedTool,
  type ToolBridge,
  type ToolServer,
} from './tool-bridge.js';

export interface CodexRunnerOptions {
  readonly sandbox: ProcessSandbox;
  /** The Jarvis MCP server with this run's identity. */
  toolServer(spec: RunSpec): ToolServer;
  paths(spec: RunSpec): { readonly artifactsDir?: string; readonly sessionsDir: string };
  /** The worker's rules: codex has no system prompt file or skills of its own here. */
  instructions(spec: RunSpec): Promise<string>;
  /** Skill folders codex may read. */
  readonly skillDirs: readonly string[];
  timeoutMs(spec: RunSpec): number;
  /** The default base branch; a task's own comes with its spec. */
  readonly baseBranch: string;
  /** Where `PATH` and `HOME` of the engine's git come from. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly redact?: (text: string) => string;
  readonly now: () => string;
  readonly authFile?: string;
  readonly connectTools?: (server: ToolServer) => Promise<ToolBridge>;
  readonly commit?: typeof commitWorktree;
}

/** The same tools the claude executor hides from these kinds of task. */
// No UI check for codex: a dev server would run its code with a network the sandbox does not give.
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
const LOGIN_FAILED = 'codex has no valid login; run `codex login` on the engine machine';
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
- You run in a sandbox. Never run \`git commit\` or \`git push\`: commit with the \`commit\` tool.
- There are no subagents: do every part of the work yourself.
- A tool named \`mcp__jarvis__x\` in these rules is your tool \`x\`.`;

const count = (value: unknown): number => (typeof value === 'number' ? value : 0);
const input = (text: string) => [{ type: 'text', text, text_elements: [] }];

/** ADR-0039: one `codex app-server` per run, inside the sandbox. */
export class CodexRunner implements AgentRunner {
  constructor(private readonly options: CodexRunnerOptions) {}

  start(spec: RunSpec, listener: RunListener): RunHandle {
    return new Execution(this.options, spec, listener);
  }
}

class Execution implements RunHandle {
  private child: SandboxProcess | undefined;
  private server: AppServer | undefined;
  private bridge: ToolBridge | undefined;
  private tools: readonly BridgedTool[] = [];
  private scratch: string | undefined;
  private threadId: string | undefined;
  private turnId: string | undefined;
  private outcome: RunOutcome | undefined;
  private stopRequested = false;
  private settled = false;
  private turns = 0;
  /** Finished tool items: the scheduler reads one turn as "did no work". */
  private steps = 0;
  private lastMessage = '';
  private preface = '';
  private endedTurn: string | undefined;
  private usageSeen = 0;
  private usage: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private resetsAt: string | undefined;
  private stderrTail = '';
  private readonly queued: string[] = [];
  private readonly steering = new Set<Promise<void>>();
  /** Paths of each file change: the approval request names only the item. */
  private readonly changes = new Map<string, string[]>();
  private chain: Promise<void> = Promise.resolve();
  private readonly finished: Promise<void>;
  private resolveFinished: () => void = () => {};

  constructor(
    private readonly options: CodexRunnerOptions,
    private readonly spec: RunSpec,
    private readonly listener: RunListener,
  ) {
    this.finished = new Promise((resolve) => {
      this.resolveFinished = resolve;
    });
    void this.launch().catch((error: Error) => {
      // A process that died on its own is reported by its exit, with more to say.
      if (this.child === undefined) return this.fail(`Cannot start codex: ${error.message}`);
      if (this.outcome === undefined) this.end(this.failure(`codex: ${error.message}`));
    });
  }

  send(text: string): void {
    if (this.outcome !== undefined) return;
    const { server, threadId, turnId } = this;
    if (server === undefined || turnId === undefined) {
      this.queued.push(text);
      return;
    }
    const steer: Promise<void> = server
      .call('turn/steer', { threadId, expectedTurnId: turnId, input: input(text) })
      .then(
        () => {},
        () => void this.queued.push(text),
      )
      .finally(() => this.steering.delete(steer));
    this.steering.add(steer);
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    this.child?.kill();
    await this.finished;
  }

  private async launch(): Promise<void> {
    const { options, spec } = this;
    this.scratch = await mkdtemp(join(tmpdir(), 'codex-run-'));
    this.bridge = await (options.connectTools ?? connectToolServer)(options.toolServer(spec));
    const hidden = spec.taskKind === 'research' ? NOT_FOR_RESEARCH : STATS_TOOLS;
    this.tools = (await this.bridge.list()).filter(
      ({ name }) => name !== 'approve' && !hidden.includes(name),
    );
    if (spec.taskKind !== 'research') this.tools = [...this.tools, COMMIT_TOOL];
    const request = await executorRequest({
      cwd: spec.cwd,
      readOnlyWorktree: spec.taskKind === 'research',
      ...options.paths(spec),
      emptyDir: this.scratch,
      skillDirs: options.skillDirs,
      authFile: options.authFile ?? defaultAuthFile(),
      timeoutMs: options.timeoutMs(spec),
    });
    if (this.stopRequested) return this.finish({ type: 'stopped' });
    const launch = await options.sandbox.start(request);
    if (launch.status !== 'ok') return this.fail(`Cannot start codex: ${launch.reason}`);
    const child = launch.process;
    this.child = child;
    const server = new AppServer(child.stdin, child.stdout, {
      notification: (method, params) => this.notified(method, params),
      request: (method, params) => this.asked(method, params),
    });
    this.server = server;
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-4096);
    });
    void child.done.then((exit) => {
      server.close();
      if (this.stopRequested) return this.finish({ type: 'stopped' });
      if (this.outcome !== undefined) return this.finish(this.outcome);
      const how =
        exit.reason === 'timeout'
          ? 'ran out of time'
          : `exited with code ${exit.code ?? 'unknown'} before the turn ended`;
      const tail = this.clean(this.stderrTail.trim());
      return this.fail(`codex ${how}${tail ? `: ${tail}` : ''}`, exit.code);
    });
    if (this.stopRequested) return child.kill();

    await server.call('initialize', {
      clientInfo: { name: 'jarvis', version: '0.0.0' },
      capabilities: { experimentalApi: true },
    });
    server.notify('initialized');
    this.threadId = await this.openThread(server);
    const threadId = this.threadId;
    this.enqueue(() => this.listener.session(threadId));
    await this.startTurn([this.preface + spec.firstMessage, ...this.queued.splice(0)].join('\n\n'));
  }

  private async openThread(server: AppServer): Promise<string> {
    const { options, spec } = this;
    const skills = options.skillDirs.map((dir) => `- ${dir}/<name>/SKILL.md`).join('\n');
    const params = {
      cwd: spec.cwd,
      approvalPolicy: 'untrusted',
      // Codex's own sandbox cannot start inside ours; ours is the boundary.
      sandbox: 'danger-full-access',
      ...(spec.model === '' ? {} : { model: spec.model }),
      developerInstructions: [
        await options.instructions(spec),
        NOTES,
        ...(skills === '' ? [] : [`Read a skill's file when a rule names it:\n${skills}`]),
      ].join('\n\n'),
    };
    const idOf = (reply: Message) => String(record(reply['thread'])['id']);
    if (spec.resumeSessionId !== undefined) {
      try {
        return idOf(
          await server.call('thread/resume', { ...params, threadId: spec.resumeSessionId }),
        );
      } catch (error) {
        // The session files are gone, or the id is another executor's: start over.
        const message = `the earlier codex session cannot be resumed: ${(error as Error).message}`;
        this.emit({ kind: 'system', payload: { subtype: 'session_lost', message } });
        this.preface =
          'Your earlier session is lost. Read context.md, spec.md, plan.md, tasks.md and decisions.md in artifactsDir and `git log` before anything else.\n\n';
      }
    }
    const dynamicTools = this.tools.map(({ name, description, inputSchema }) => ({
      type: 'function',
      name,
      description: description ?? name,
      inputSchema,
    }));
    return idOf(await server.call('thread/start', { ...params, dynamicTools }));
  }

  private async startTurn(text: string): Promise<void> {
    // Counted first: the end of a turn can arrive together with the reply that started it.
    this.turns += 1;
    const reply = await this.server!.call('turn/start', {
      threadId: this.threadId,
      input: input(text),
    });
    const id = String(record(reply['turn'])['id']);
    if (id === this.endedTurn) return;
    this.turnId = id;
    // What arrived while the turn was being started.
    for (const late of this.queued.splice(0)) this.send(late);
  }

  private notified(method: string, params: Message): void {
    if (method === 'item/started') this.itemStarted(record(params['item']));
    else if (method === 'item/completed') this.itemCompleted(record(params['item']));
    else if (method === 'thread/tokenUsage/updated') this.addUsage(record(params['tokenUsage']));
    else if (method === 'account/rateLimits/updated') this.keepLimits(params);
    else if (method === 'turn/completed') void this.turnCompleted(record(params['turn']));
  }

  private itemStarted(item: Message): void {
    const toolUseId = String(item['id']);
    let name: string;
    let args: unknown;
    if (item['type'] === 'commandExecution') {
      [name, args] = ['Bash', { command: item['command'] }];
    } else if (item['type'] === 'fileChange') {
      const paths = (Array.isArray(item['changes']) ? item['changes'] : []).flatMap((change) =>
        [record(change)['path'], record(record(change)['kind'])['move_path']].filter(
          (path): path is string => typeof path === 'string',
        ),
      );
      this.changes.set(toolUseId, paths);
      [name, args] = ['Edit', { file_path: paths.join(', ') }];
    } else if (item['type'] === 'dynamicToolCall') {
      [name, args] = [`mcp__jarvis__${String(item['tool'])}`, item['arguments']];
    } else return;
    this.emit({ kind: 'tool_use', payload: { toolUseId, name, input: args as never } });
  }

  private itemCompleted(item: Message): void {
    const toolUseId = String(item['id']);
    const type = item['type'];
    if (type === 'agentMessage') {
      this.lastMessage = String(item['text']);
      this.emit({ kind: 'text', payload: { text: this.lastMessage } });
    } else if (type === 'commandExecution' || type === 'fileChange' || type === 'dynamicToolCall') {
      this.steps += 1;
      const content =
        type === 'commandExecution'
          ? String(item['aggregatedOutput'] ?? '')
          : type === 'dynamicToolCall'
            ? (Array.isArray(item['contentItems']) ? item['contentItems'] : [])
                .map((part) => String(record(part)['text'] ?? ''))
                .join('\n')
            : String(item['status']);
      const isError = item['status'] !== 'completed' || item['success'] === false;
      this.emit({ kind: 'tool_result', payload: { toolUseId, content, isError } });
    }
  }

  private addUsage(tokens: Message): void {
    const total = count(record(tokens['total'])['totalTokens']);
    // The same numbers may be told twice.
    if (total === this.usageSeen) return;
    this.usageSeen = total;
    const last = record(tokens['last']);
    const cached = count(last['cachedInputTokens']);
    const usage = {
      input: Math.max(0, count(last['inputTokens']) - cached),
      output: count(last['outputTokens']),
      cacheRead: cached,
      cacheWrite: 0,
    };
    this.usage = {
      input: this.usage.input + usage.input,
      output: this.usage.output + usage.output,
      cacheRead: this.usage.cacheRead + cached,
      cacheWrite: 0,
    };
    this.enqueue(() => this.listener.usage(`codex-${this.spec.runId}-${total}`, usage));
  }

  /** Only the plan's own limit: codex also reports others, with empty windows. */
  private keepLimits(reply: Message): void {
    const limitId = record(reply['rateLimits'])['limitId'];
    if (typeof limitId === 'string' && limitId !== 'codex') return;
    const found = readLimits(reply, this.options.now());
    if (found === null) return;
    this.resetsAt = found.resetsAt ?? this.resetsAt;
    this.enqueue(() => this.listener.subscriptionLimits(found.limits));
  }

  private async turnCompleted(turn: Message): Promise<void> {
    this.turnId = undefined;
    this.endedTurn = String(turn['id']);
    await Promise.all(this.steering);
    if (this.outcome !== undefined) return;
    const error = record(turn['error']);
    const kind = error['codexErrorInfo'];
    const said = this.clean(String(error['message'] ?? `the turn ${String(turn['status'])}`));
    if (kind === 'usageLimitExceeded') return this.limitReached();
    if (kind === 'unauthorized') return this.end(this.failure(LOGIN_FAILED));
    if (turn['status'] !== 'completed') return this.end(this.failure(`codex: ${said}`));
    if (this.queued.length > 0) {
      return this.startTurn(this.queued.splice(0).join('\n\n')).catch((failed: Error) =>
        this.end(this.failure(`codex: ${failed.message}`)),
      );
    }
    this.end({
      type: 'result',
      subtype: 'success',
      ...(this.lastMessage === '' ? {} : { message: this.clean(this.lastMessage) }),
      ...this.totals(),
    });
  }

  private async limitReached(): Promise<void> {
    // The reply holds the reset time; without it the last update has to do.
    const reply = await this.server!.call('account/rateLimits/read', {}).catch(() => null);
    if (reply !== null) this.keepLimits(reply);
    const when = this.resetsAt === undefined ? '' : `; resets at ${this.resetsAt}`;
    this.end({ type: 'rate_limited', message: `codex usage limit reached${when}` });
  }

  private totals() {
    const model = this.spec.model === '' ? 'codex' : this.spec.model;
    return {
      costUsd: 0,
      turns: this.turns + this.steps,
      usage: this.usage,
      modelUsage: { [model]: { ...this.usage, costUsd: 0 } },
    };
  }

  private failure(message: string): RunOutcome {
    return { type: 'exit', code: null, message };
  }

  /** The run is over: let the process end, and make it if it does not. */
  private end(outcome: RunOutcome): void {
    this.outcome = outcome;
    if (outcome.type === 'exit') {
      this.emit({ kind: 'error', payload: { message: outcome.message ?? 'codex failed' } });
    }
    this.child?.stdin.end();
    const timer = setTimeout(() => this.child?.kill(), EXIT_GRACE_MS);
    void this.finished.then(() => clearTimeout(timer));
  }

  private async asked(method: string, params: Message): Promise<unknown> {
    if (method === 'item/tool/call') return this.callTool(params);
    const itemId = String(params['itemId']);
    const verdict = async (allowed: Promise<boolean>) => ({
      decision: (await allowed.catch(() => false)) ? 'accept' : 'decline',
    });
    if (method === 'item/commandExecution/requestApproval') {
      const command = params['command'];
      const bases = [this.options.baseBranch, this.spec.baseBranch ?? this.options.baseBranch];
      if (typeof command !== 'string' || deniedCommand(command, bases)) {
        return { decision: 'decline' };
      }
      return verdict(this.askOwner('Bash', { command }, itemId));
    }
    if (method === 'item/fileChange/requestApproval') {
      // A request for write access to a whole folder is never granted.
      if (typeof params['grantRoot'] === 'string') return { decision: 'decline' };
      const paths = this.changes.get(itemId) ?? [];
      const { artifactsDir } = this.options.paths(this.spec);
      const writable = [
        ...(this.spec.taskKind === 'research' ? [] : [this.spec.cwd]),
        ...(artifactsDir === undefined ? [] : [artifactsDir]),
      ];
      const judged = judgeChange(paths, this.spec.cwd, writable);
      if (judged !== 'ask') return { decision: judged === 'accept' ? 'accept' : 'decline' };
      return verdict(this.askOwner('Edit', { file_path: paths.join(', ') }, itemId));
    }
    if (method.endsWith('/requestApproval')) return { decision: 'decline' };
    throw new Error(`${method} is not supported`);
  }

  private async askOwner(tool: string, args: Message, itemId: string): Promise<boolean> {
    const reply = await this.bridge!.call('approve', {
      tool_name: tool,
      input: args,
      tool_use_id: itemId,
    });
    return !reply.isError && record(JSON.parse(reply.text))['behavior'] === 'allow';
  }

  private async callTool(params: Message): Promise<unknown> {
    const name = String(params['tool']);
    const answer = (text: string, success: boolean) => ({
      contentItems: [{ type: 'inputText', text }],
      success,
    });
    if (!this.tools.some((tool) => tool.name === name)) return answer('unknown tool', false);
    try {
      if (name !== COMMIT_TOOL.name) {
        const result = await this.bridge!.call(name, params['arguments']);
        return answer(result.text, !result.isError);
      }
      const message = record(params['arguments'])['message'];
      if (typeof message !== 'string' || message.trim() === '') {
        return answer('a commit message is required', false);
      }
      const result = await (this.options.commit ?? commitWorktree)({
        cwd: this.spec.cwd,
        taskId: this.spec.taskId ?? '',
        baseBranch: this.spec.baseBranch ?? this.options.baseBranch,
        message,
        env: this.options.env,
      });
      return answer(JSON.stringify(result), result.ok);
    } catch (error) {
      return answer(this.clean((error as Error).message), false);
    }
  }

  private clean(text: string): string {
    return scrub((this.options.redact ?? ((same: string) => same))(text));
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

  private async finish(outcome: RunOutcome): Promise<void> {
    if (this.settled) return;
    this.settled = true;
    await this.bridge?.close().catch(() => {});
    if (this.scratch !== undefined) await rm(this.scratch, { recursive: true, force: true });
    this.enqueue(() => this.listener.exit(outcome));
    await this.chain;
    this.resolveFinished();
  }
}
