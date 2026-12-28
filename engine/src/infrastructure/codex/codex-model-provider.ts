import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { TokenUsage } from '@jarvis/shared';
import type {
  ModelProvider,
  ModelRequest,
  ModelResult,
  ProviderBlock,
} from '../../application/ports/model-provider.js';
import type { ProcessSandbox } from '../../application/ports/process-sandbox.js';
import type { SubscriptionLimits } from '../../domain/index.js';
import { copyWorkspace } from '../sandbox/workspace-copy.js';
import { CodexAccount, isLoginError, readLimits, type CodexLimits } from './codex-account.js';
import {
  authMount,
  CODEX_COMMAND,
  CODEX_ENV,
  CODEX_HOSTS,
  defaultAuthFile,
  hasLogin,
  LOGIN_EXPIRED,
  scrub,
  scrubDeep,
} from './codex-sandbox.js';

/** More than any review: a CLI that prints this much is broken. */
const MAX_OUTPUT_CHARS = 20_000_000;
const QUOTA = /usage limit|quota|rate.?limit|hit your .*limit|limit reached|\b429\b/i;
/** What a command says when a sandbox, not the repository, stopped it. */
// Only at the start: further down the output is repository content, which may mention any of these.
const SANDBOX_FAILURE = /^\s*(?:bwrap:|landlock|(?:linux )?sandbox (?:error|denied))/i;
const NOT_LOGGED_IN = 'codex has no valid login; run `codex login` on the engine machine';

export function execArgs(schemaFile: string, model: string | undefined): string[] {
  return [
    'exec',
    '--json',
    '--ephemeral',
    // Nothing from the reviewed tree or from the machine configures the run.
    '--ignore-user-config',
    '--ignore-rules',
    // The branch under review must not instruct its own reviewer through `AGENTS.md`.
    '-c',
    'project_doc_max_bytes=0',
    // Codex's own sandbox cannot start inside ours; ours is the boundary (ADR-0039).
    '--sandbox',
    'danger-full-access',
    '--output-schema',
    schemaFile,
    ...(model === undefined ? [] : ['--model', model]),
    // The prompt comes on stdin.
    '-',
  ];
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const count = (value: unknown): number => (typeof value === 'number' ? value : 0);

/** What `codex exec --json` printed, or what went wrong instead. */
export function readEvents(stdout: string, stderr: string): ModelResult {
  let answer: string | undefined;
  let tokens: TokenUsage | null = null;
  let completed = false;
  let read = 0;
  let failedReads = 0;
  let blocked: string | undefined;
  const errors: string[] = [];
  for (const line of stdout.split('\n')) {
    let event: Record<string, unknown>;
    try {
      event = record(JSON.parse(line));
    } catch {
      continue;
    }
    const item = record(event['item']);
    if (event['type'] === 'item.completed' && item['type'] === 'agent_message') {
      answer = String(item['text']);
    } else if (event['type'] === 'item.completed' && item['type'] === 'command_execution') {
      if (item['exit_code'] === 0) read += 1;
      else {
        failedReads += 1;
        const said = String(item['aggregated_output'] ?? '');
        if (SANDBOX_FAILURE.test(said)) blocked = said;
      }
    } else if (event['type'] === 'turn.completed') {
      completed = true;
      const usage = record(event['usage']);
      const cached = count(usage['cached_input_tokens']);
      tokens = {
        input: Math.max(0, count(usage['input_tokens']) - cached),
        output: count(usage['output_tokens']),
        cacheRead: cached,
        cacheWrite: 0,
      };
    } else if (event['type'] === 'turn.failed') {
      errors.push(String(record(event['error'])['message']));
    } else if (event['type'] === 'error') {
      errors.push(String(event['message']));
    }
  }
  if (!completed || answer === undefined) {
    const said = scrub(errors.join('\n') || stderr.trim() || 'codex ended without an answer');
    const status = LOGIN_EXPIRED.test(said)
      ? 'not_logged_in'
      : QUOTA.test(said)
        ? 'quota'
        : 'unavailable';
    return { status, detail: said.slice(0, 500), tokens };
  }
  // A reviewer that could not read the code still answers in the right shape, with made-up facts.
  if (blocked !== undefined || (failedReads > 0 && read === 0)) {
    const said = scrub(blocked ?? 'every command codex ran failed').slice(0, 300);
    return { status: 'unavailable', detail: `codex could not read the code: ${said}`, tokens };
  }
  // The diff in the prompt may be cut or left out, so an answer without a single read proves nothing.
  if (read === 0) {
    const detail = 'no command read the code; open the changed files before answering';
    return { status: 'malformed', detail, tokens };
  }
  try {
    return { status: 'ok', output: scrubDeep(JSON.parse(answer)), tokens };
  } catch {
    return { status: 'malformed', detail: 'the answer is not JSON', tokens };
  }
}

export interface CodexModelProviderOptions {
  readonly sandbox: ProcessSandbox;
  readonly saveLimits: (limits: SubscriptionLimits) => Promise<void>;
  readonly redact: (text: string) => string;
  readonly now: () => string;
  readonly authFile?: string;
}

/** ADR-0037, ADR-0039: a one-shot `codex exec` over a copy of the task's commit, in the sandbox. */
export class CodexModelProvider implements ModelProvider {
  private readonly authFile: string;
  private readonly account: CodexAccount;

  constructor(private readonly options: CodexModelProviderOptions) {
    this.authFile = options.authFile ?? defaultAuthFile();
    this.account = new CodexAccount(options.sandbox, this.authFile);
  }

  /** Costs no tokens. Null also when the limits cannot be read: the run itself then tells. */
  async checkQuota(signal?: AbortSignal): Promise<ProviderBlock | null> {
    if (!(await hasLogin(this.authFile))) {
      return { status: 'not_logged_in', detail: NOT_LOGGED_IN };
    }
    let reply = await this.account.limits(signal);
    if (isLoginError(reply)) {
      if (!(await this.account.renew(signal))) {
        return { status: 'not_logged_in', detail: NOT_LOGGED_IN };
      }
      reply = await this.account.limits(signal);
      if (isLoginError(reply)) return { status: 'not_logged_in', detail: NOT_LOGGED_IN };
    }
    const found = reply.status === 'ok' ? await this.keep(reply.result) : null;
    if (!found?.exhausted) return null;
    return {
      status: 'quota',
      detail: 'the codex usage limit is used up',
      ...(found.resetsAt === undefined ? {} : { resetsAt: found.resetsAt }),
    };
  }

  async run(request: ModelRequest): Promise<ModelResult> {
    if (!(await hasLogin(this.authFile))) {
      return { status: 'not_logged_in', detail: NOT_LOGGED_IN, tokens: null };
    }
    let result = await this.exec(request);
    if (result.status === 'not_logged_in' && (await this.account.renew(request.signal))) {
      result = await this.exec(request);
    }
    if (result.status === 'not_logged_in') return { ...result, detail: NOT_LOGGED_IN };
    if (result.status === 'ok') return result;
    return { ...result, detail: this.options.redact(result.detail) };
  }

  private async keep(limitsResult: unknown): Promise<CodexLimits | null> {
    const found = readLimits(limitsResult, this.options.now());
    // Keeping the numbers is a convenience: it must not fail a review.
    if (found !== null) await this.options.saveLimits(found.limits).catch(() => {});
    return found;
  }

  private async exec(request: ModelRequest): Promise<ModelResult> {
    const scratch = await mkdtemp(join(tmpdir(), 'codex-review-')).catch(() => null);
    if (scratch === null) {
      return { status: 'unavailable', detail: 'no temporary directory', tokens: null };
    }
    try {
      const repo = join(scratch, 'repo');
      const schemaFile = join(scratch, 'schema.json');
      await copyWorkspace(request.cwd, repo);
      await writeFile(schemaFile, JSON.stringify(request.jsonSchema));
      const launch = await this.options.sandbox.start({
        command: CODEX_COMMAND,
        args: execArgs(schemaFile, request.model),
        cwd: repo,
        env: CODEX_ENV,
        mounts: [{ source: scratch }, authMount(this.authFile)],
        allowHosts: CODEX_HOSTS,
        timeoutMs: request.timeoutMs,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      if (launch.status !== 'ok') {
        return { status: 'unavailable', detail: launch.reason, tokens: null };
      }
      const { process: child } = launch;
      let stdout = '';
      let stderr = '';
      createInterface({ input: child.stdout }).on('line', (line) => {
        stdout += `${line}\n`;
        if (stdout.length > MAX_OUTPUT_CHARS) child.kill();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-2000);
      });
      child.stdin.end(request.prompt);
      const exit = await child.done;
      if (exit.reason === 'timeout') {
        return { status: 'timeout', detail: `no answer in ${request.timeoutMs} ms`, tokens: null };
      }
      return readEvents(stdout, stderr);
    } catch (error) {
      // A failed copy or mount is this reviewer's failure, not the whole round's.
      const detail = scrub((error as Error).message).slice(0, 500);
      return { status: 'unavailable', detail, tokens: null };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}
