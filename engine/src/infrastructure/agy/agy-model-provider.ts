import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TokenUsage } from '@jarvis/shared';
import type {
  ModelProvider,
  ModelRequest,
  ModelResult,
  ProviderBlock,
} from '../../application/ports/model-provider.js';
import type { ProcessSandbox } from '../../application/ports/process-sandbox.js';
import type { SubscriptionLimits } from '../../domain/index.js';
import { scrub, scrubDeep } from '../sandbox/scrub.js';
import { copyWorkspace } from '../sandbox/workspace-copy.js';
import {
  AgyAccount,
  isLoginError,
  lastObject,
  readAllLimits,
  readLimits,
  type AgyLimits,
} from './agy-account.js';
import {
  AGY_COMMAND,
  AGY_ENV,
  AGY_HOSTS,
  defaultLogin,
  hasLogin,
  LOGIN_EXPIRED,
  loginMounts,
  QUOTA,
  type AgyLogin,
} from './agy-sandbox.js';
import { addReceipts, checkReceipts } from './receipts.js';

/** More than any review: a CLI that prints this much is broken. */
const MAX_OUTPUT_CHARS = 20_000_000;
const NOT_LOGGED_IN = 'agy has no valid login; run `agy login` on the engine machine';

/** The request itself goes on stdin: the command line is readable by other users. */
export function printArgs(
  schemaFile: string,
  model: string | undefined,
  timeoutMs: number,
): string[] {
  return [
    '--print=',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--json-schema',
    schemaFile,
    '--disable-slash-commands',
    '--print-timeout',
    `${Math.ceil(timeoutMs / 1000)}s`,
    ...(model === undefined ? [] : ['--model', model]),
  ];
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const count = (value: unknown): number => (typeof value === 'number' ? value : 0);

/** One message of `--input-format stream-json`. */
const userMessage = (content: string): string =>
  `${JSON.stringify({ event: 'user', message: { role: 'user', content } })}\n`;

/** The object of the `result` event; whatever was printed instead when there is none. */
function finalReply(stdout: string): Record<string, unknown> | null {
  for (const line of stdout.split('\n').reverse()) {
    if (!line.startsWith('{')) continue;
    try {
      const event = record(JSON.parse(line));
      if (event['event'] === 'result') return record(event['result']);
    } catch {
      // A line cut short, or part of a printed object.
    }
  }
  return lastObject(stdout);
}

/** What `agy --print --output-format stream-json` printed, or what went wrong instead. */
export function readAnswer(stdout: string, stderr: string): ModelResult {
  const reply = finalReply(stdout);
  const usage = record(reply?.['usage']);
  const tokens: TokenUsage | null =
    reply?.['usage'] === undefined
      ? null
      : {
          input: count(usage['input_tokens']),
          output: count(usage['output_tokens']),
          cacheRead: count(usage['cache_read_tokens']),
          cacheWrite: 0,
        };
  if (reply?.['status'] !== 'SUCCESS') {
    const error = reply?.['error'];
    const said = scrub(
      (typeof error === 'string' ? error : JSON.stringify(error)) ||
        stderr.trim() ||
        'agy ended without an answer',
    );
    const status = LOGIN_EXPIRED.test(said)
      ? 'not_logged_in'
      : QUOTA.test(said)
        ? 'quota'
        : 'unavailable';
    return { status, detail: said.slice(0, 500), tokens };
  }
  // A refused tool still ends in SUCCESS: the answer was given without what agy wanted to see.
  const denied = reply['denied_actions'];
  if (denied !== undefined && denied !== null && !(Array.isArray(denied) && denied.length === 0)) {
    const detail = `agy was refused an action: ${scrub(JSON.stringify(denied)).slice(0, 300)}`;
    return { status: 'malformed', detail, tokens };
  }
  const output = reply['structured_output'];
  if (typeof output !== 'object' || output === null) {
    return { status: 'malformed', detail: 'the answer has no structured output', tokens };
  }
  return { status: 'ok', output: scrubDeep(output), tokens };
}

export interface AgyModelProviderOptions {
  readonly sandbox: ProcessSandbox;
  readonly saveLimits: (limits: SubscriptionLimits) => Promise<void>;
  readonly redact: (text: string) => string;
  readonly now: () => string;
  readonly login?: AgyLogin;
}

/** ADR-0037, ADR-0039: a one-shot `agy --print` over a read-only copy of the task's commit. */
export class AgyModelProvider implements ModelProvider {
  private readonly login: AgyLogin;
  private readonly account: AgyAccount;

  constructor(private readonly options: AgyModelProviderOptions) {
    this.login = options.login ?? defaultLogin();
    this.account = new AgyAccount(options.sandbox, this.login);
  }

  /** Costs no tokens. Only a dead login blocks: the run itself tells whether the quota is used up. */
  async checkQuota(signal?: AbortSignal): Promise<ProviderBlock | null> {
    const loggedOut: ProviderBlock = { status: 'not_logged_in', detail: NOT_LOGGED_IN };
    if (!(await hasLogin(this.login))) return loggedOut;
    let reply = await this.account.usage(signal);
    if (isLoginError(reply)) {
      if (!(await this.account.renew())) return loggedOut;
      reply = await this.account.usage(signal);
      if (isLoginError(reply)) return loggedOut;
    }
    if (reply.status !== 'ok') return null;
    // Keeping the numbers is a convenience: it must not fail a review.
    for (const limits of readAllLimits(reply.result, this.options.now())) {
      await this.options.saveLimits(limits).catch(() => {});
    }
    // "Used up" in the report blocks nothing: it has said so while requests still passed.
    return null;
  }

  async run(request: ModelRequest): Promise<ModelResult> {
    if (!(await hasLogin(this.login))) {
      return { status: 'not_logged_in', detail: NOT_LOGGED_IN, tokens: null };
    }
    let result = await this.print(request);
    if (result.status === 'not_logged_in' && (await this.account.renew())) {
      result = await this.print(request);
    }
    if (result.status === 'not_logged_in') return { ...result, detail: NOT_LOGGED_IN };
    if (result.status === 'ok') return result;
    if (result.status === 'unavailable' || result.status === 'quota') {
      const found = await this.exhaustedLimits(request);
      if (found !== null) {
        result = {
          ...result,
          status: 'quota',
          ...(found.resetsAt === undefined ? {} : { resetsAt: found.resetsAt }),
        };
      }
    }
    return { ...result, detail: this.options.redact(result.detail) };
  }

  /** Asked only after a failed request: does the report explain the failure? */
  private async exhaustedLimits(request: ModelRequest): Promise<AgyLimits | null> {
    const reply = await this.account.usage(request.signal).catch(() => null);
    if (reply?.status !== 'ok') return null;
    const found = readLimits(reply.result, request.model, this.options.now());
    return found?.exhausted === true ? found : null;
  }

  private async print(request: ModelRequest): Promise<ModelResult> {
    const scratch = await mkdtemp(join(tmpdir(), 'agy-review-')).catch(() => null);
    if (scratch === null) {
      return { status: 'unavailable', detail: 'no temporary directory', tokens: null };
    }
    try {
      const repo = join(scratch, 'repo');
      const schemaFile = join(scratch, 'schema.json');
      await copyWorkspace(request.cwd, repo);
      const sent = addReceipts(request.prompt, request.jsonSchema);
      await writeFile(schemaFile, JSON.stringify(sent.jsonSchema));
      const launch = await this.options.sandbox.start({
        command: AGY_COMMAND,
        args: printArgs(schemaFile, request.model, request.timeoutMs),
        cwd: repo,
        env: AGY_ENV,
        // Read-only: in print mode agy writes files without asking.
        mounts: [{ source: scratch }, ...loginMounts(this.login)],
        allowHosts: AGY_HOSTS,
        timeoutMs: request.timeoutMs,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      if (launch.status !== 'ok') {
        return { status: 'unavailable', detail: launch.reason, tokens: null };
      }
      const { process: child } = launch;
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stdout.length > MAX_OUTPUT_CHARS) child.kill();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-2000);
      });
      // A CLI that exits early closes the pipe; its output says why.
      child.stdin.on('error', () => {});
      child.stdin.end(userMessage(sent.prompt));
      const exit = await child.done;
      if (exit.reason === 'timeout') {
        return { status: 'timeout', detail: `no answer in ${request.timeoutMs} ms`, tokens: null };
      }
      return checkReceipts(readAnswer(stdout, stderr), sent.codes);
    } catch (error) {
      // A failed copy or mount is this reviewer's failure, not the whole round's.
      const detail = scrub((error as Error).message).slice(0, 500);
      return { status: 'unavailable', detail, tokens: null };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}
