import { copyFile, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProcessSandbox, SandboxMount } from '../../application/ports/process-sandbox.js';
import {
  quotaGroup,
  type SubscriptionLimits,
  type SubscriptionWindow,
} from '../../domain/index.js';
import { scrub } from '../sandbox/scrub.js';
import { sandboxedVersion, type VersionReply } from '../sandbox/version.js';
import {
  AGY_COMMAND,
  AGY_ENV,
  AGY_HOSTS,
  LOGIN_EXPIRED,
  loginMounts,
  renewalMounts,
  TOKEN_FILE,
  type AgyLogin,
} from './agy-sandbox.js';

const USAGE_TIMEOUT_MS = 60_000;

export interface AgyLimits {
  readonly limits: SubscriptionLimits;
  readonly exhausted: boolean;
  readonly resetsAt?: string;
}

export type UsageReply =
  | { readonly status: 'ok'; readonly result: unknown }
  | { readonly status: 'error'; readonly detail: string };

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The last JSON object agy printed; notices may come before it. */
export function lastObject(stdout: string): Record<string, unknown> | null {
  const text = stdout.trim();
  const starts = [0];
  for (let at = text.indexOf('\n{'); at !== -1; at = text.indexOf('\n{', at + 1)) {
    starts.push(at + 1);
  }
  for (const start of starts.reverse()) {
    try {
      return record(JSON.parse(text.slice(start)));
    } catch {
      // Not the start of the object.
    }
  }
  return null;
}

/** Gemini models share one quota, Claude and GPT models another. */
const isOtherGroup = (name: string): boolean => quotaGroup('agy', name) === 'claude_gpt';

/** Every quota group one `agy usage` answer names. */
export const readAllLimits = (result: unknown, observedAt: string): SubscriptionLimits[] =>
  ['gemini', 'claude'].flatMap((model) => readLimits(result, model, observedAt)?.limits ?? []);

/** What `agy usage` answered for the group of `model`; null when it carries no window. */
export function readLimits(
  result: unknown,
  model: string | undefined,
  observedAt: string,
): AgyLimits | null {
  const groups = list(record(record(record(result)['command'])['data'])['groups']).map(record);
  const other = isOtherGroup(model ?? '');
  const group = groups.find((found) => {
    // Everything that names the group; the numbers are not part of the name.
    const said = JSON.stringify({ ...found, buckets: undefined });
    return other ? isOtherGroup(said) : /gemini/i.test(said);
  });
  let fiveHour: SubscriptionWindow | null = null;
  let sevenDay: SubscriptionWindow | null = null;
  const resets: string[] = [];
  let exhausted = false;
  for (const bucket of list(group?.['buckets']).map(record)) {
    const left = bucket['remaining_fraction'];
    if (typeof left !== 'number') continue;
    const at = Date.parse(String(bucket['reset_time'] ?? ''));
    const resetsAt = Number.isNaN(at) ? '' : new Date(at).toISOString();
    if (left <= 0) {
      exhausted = true;
      if (resetsAt !== '') resets.push(resetsAt);
    }
    // A window without a reset time cannot be stored.
    if (resetsAt === '') continue;
    const window = {
      utilization: 1 - left,
      resetsAt,
      status: left <= 0 ? 'rejected' : 'allowed',
    };
    if (bucket['window'] === '5h') fiveHour = window;
    else if (bucket['window'] === 'weekly') sevenDay = window;
  }
  if (fiveHour === null && sevenDay === null && !exhausted) return null;
  const resetsAt = resets.sort().at(-1);
  return {
    limits: { fiveHour, sevenDay, observedAt, group: quotaGroup('agy', model ?? '') },
    exhausted,
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

const identity = (path: string): Promise<string> =>
  stat(path).then((s) => `${s.ino}:${s.mtimeMs}:${s.size}`);

/** `agy usage` in the sandbox: no task text, no code, no model, no tokens spent. */
export class AgyAccount {
  private renewing: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly sandbox: ProcessSandbox,
    private readonly login: AgyLogin,
  ) {}

  version(signal?: AbortSignal): Promise<VersionReply> {
    return sandboxedVersion(this.sandbox, AGY_COMMAND, AGY_ENV, signal);
  }

  usage(signal?: AbortSignal): Promise<UsageReply> {
    return this.call(loginMounts(this.login), signal);
  }

  /**
   * The only run that may write the token, and only to a copy: the owner's file is replaced in one
   * step, after agy answered. One renewal at a time.
   */
  renew(): Promise<boolean> {
    const next = this.renewing.then(() => this.renewCopy()).catch(() => false);
    this.renewing = next;
    return next;
  }

  private async renewCopy(): Promise<boolean> {
    const directory = await mkdtemp(join(tmpdir(), 'agy-login-'));
    const staged = `${this.login.token}.new-${process.pid}`;
    try {
      const copy = join(directory, TOKEN_FILE);
      const original = await identity(this.login.token);
      await copyFile(this.login.token, copy);
      const copied = await identity(copy);
      const reply = await this.call(renewalMounts(this.login, directory));
      if (reply.status !== 'ok') return false;
      // Untouched copy, or a login the owner renewed meanwhile: nothing to write back.
      if ((await identity(copy)) === copied) return true;
      if ((await identity(this.login.token)) !== original) return true;
      await copyFile(copy, staged);
      await rename(staged, this.login.token);
      return true;
    } finally {
      await rm(staged, { force: true });
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async call(mounts: SandboxMount[], signal?: AbortSignal): Promise<UsageReply> {
    const failed = (detail: string): UsageReply => ({
      status: 'error',
      detail: scrub(detail).slice(0, 500),
    });
    try {
      const launch = await this.sandbox.start({
        command: AGY_COMMAND,
        args: ['usage', '--output-format', 'json'],
        cwd: '/tmp',
        env: AGY_ENV,
        mounts,
        allowHosts: AGY_HOSTS,
        timeoutMs: USAGE_TIMEOUT_MS,
        ...(signal === undefined ? {} : { signal }),
      });
      if (launch.status !== 'ok') return failed(launch.reason);
      const { process: child } = launch;
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout = (stdout + chunk).slice(-100_000)));
      child.stderr.on('data', (chunk: Buffer) => (stderr = (stderr + chunk).slice(-2000)));
      child.stdin.end();
      await child.done;
      const result = lastObject(stdout);
      if (result !== null && record(record(result['command'])['data'])['groups'] !== undefined) {
        return { status: 'ok', result };
      }
      return failed(`${stderr}\n${stdout}`.trim() || 'agy usage gave no answer');
    } catch (error) {
      return failed((error as Error).message);
    }
  }
}

export const isLoginError = (reply: UsageReply): boolean =>
  reply.status === 'error' && LOGIN_EXPIRED.test(reply.detail);
