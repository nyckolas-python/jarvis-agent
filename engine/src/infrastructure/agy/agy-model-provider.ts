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
import { AgyAccount, isLoginError, lastObject, readLimits } from './agy-account.js';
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

/** More than any review: a CLI that prints this much is broken. */
const MAX_OUTPUT_CHARS = 20_000_000;
/** One argument of a Linux process is limited to 128 KiB. */
const MAX_PROMPT_ARG_BYTES = 100_000;
const PROMPT_FILE = 'review-request.md';
const NOT_LOGGED_IN = 'agy has no valid login; run `agy login` on the engine machine';

export function printArgs(
  prompt: string,
  schemaFile: string,
  model: string | undefined,
  timeoutMs: number,
): string[] {
  return [
    '--print',
    prompt,
    '--output-format',
    'json',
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

/** What `agy --print --output-format json` printed, or what went wrong instead. */
export function readAnswer(stdout: string, stderr: string): ModelResult {
  const reply = lastObject(stdout);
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

  /**
   * Costs no tokens; `model` picks the quota group. Limits that cannot be read block nothing: the
   * run itself then tells.
   */
  async checkQuota(signal?: AbortSignal, model?: string): Promise<ProviderBlock | null> {
    const loggedOut: ProviderBlock = { status: 'not_logged_in', detail: NOT_LOGGED_IN };
    if (!(await hasLogin(this.login))) return loggedOut;
    let reply = await this.account.usage(signal);
    if (isLoginError(reply)) {
      if (!(await this.account.renew())) return loggedOut;
      reply = await this.account.usage(signal);
      if (isLoginError(reply)) return loggedOut;
    }
    if (reply.status !== 'ok') return null;
    const found = readLimits(reply.result, model, this.options.now());
    if (found === null) return null;
    // Keeping the numbers is a convenience: it must not fail a review.
    await this.options.saveLimits(found.limits).catch(() => {});
    if (!found.exhausted) return null;
    return {
      status: 'quota',
      detail: 'the agy usage limit is used up',
      ...(found.resetsAt === undefined ? {} : { resetsAt: found.resetsAt }),
    };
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
    return { ...result, detail: this.options.redact(result.detail) };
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
      await writeFile(schemaFile, JSON.stringify(request.jsonSchema));
      let prompt = request.prompt;
      const extra: string[] = [];
      // Beside the copy, never in it: the branch controls what a path in the copy points at.
      if (Buffer.byteLength(prompt) > MAX_PROMPT_ARG_BYTES) {
        const file = join(scratch, PROMPT_FILE);
        await writeFile(file, prompt);
        prompt = `Read the whole file ${file} and do what it says.`;
        extra.push('--add-dir', scratch);
      }
      const launch = await this.options.sandbox.start({
        command: AGY_COMMAND,
        args: [...printArgs(prompt, schemaFile, request.model, request.timeoutMs), ...extra],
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
      child.stdin.end();
      const exit = await child.done;
      if (exit.reason === 'timeout') {
        return { status: 'timeout', detail: `no answer in ${request.timeoutMs} ms`, tokens: null };
      }
      return readAnswer(stdout, stderr);
    } catch (error) {
      // A failed copy or mount is this reviewer's failure, not the whole round's.
      const detail = scrub((error as Error).message).slice(0, 500);
      return { status: 'unavailable', detail, tokens: null };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}
