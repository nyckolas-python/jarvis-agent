import { createInterface } from 'node:readline';
import type { ProcessSandbox } from '../../application/ports/process-sandbox.js';
import type { SubscriptionLimits, SubscriptionWindow } from '../../domain/index.js';
import {
  authMount,
  CODEX_COMMAND,
  CODEX_ENV,
  CODEX_HOSTS,
  LOGIN_EXPIRED,
  scrub,
} from './codex-sandbox.js';
import { sandboxedVersion, type VersionReply } from '../sandbox/version.js';

const APP_SERVER_TIMEOUT_MS = 60_000;
/** Windows up to a day are stored as the short one, up to 8 days as the weekly one, then 30 days. */
const SHORT_WINDOW_MINS = 24 * 60;
const WEEK_WINDOW_MINS = 8 * 24 * 60;

export interface CodexLimits {
  readonly limits: SubscriptionLimits;
  readonly exhausted: boolean;
  readonly resetsAt?: string;
}

type Reply =
  | { readonly status: 'ok'; readonly result: unknown }
  | { readonly status: 'error'; readonly detail: string };

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

/** What `account/rateLimits/read` answered; null when it carries no window. */
export function readLimits(result: unknown, observedAt: string): CodexLimits | null {
  const rate = record(record(result)['rateLimits']);
  let fiveHour: SubscriptionWindow | null = null;
  let sevenDay: SubscriptionWindow | null = null;
  let thirtyDay: SubscriptionWindow | null = null;
  const resets: string[] = [];
  let exhausted = typeof rate['rateLimitReachedType'] === 'string';
  for (const raw of [rate['primary'], rate['secondary']]) {
    const w = record(raw);
    const used = w['usedPercent'];
    if (typeof used !== 'number') continue;
    const at = w['resetsAt'];
    const resetsAt = typeof at === 'number' ? new Date(at * 1000).toISOString() : '';
    const mins = typeof w['windowDurationMins'] === 'number' ? w['windowDurationMins'] : 0;
    const window = {
      utilization: used / 100,
      resetsAt,
      status: used >= 100 ? 'rejected' : 'allowed',
    };
    // A window without a reset time cannot be stored.
    if (resetsAt !== '') {
      if (mins <= SHORT_WINDOW_MINS) fiveHour = window;
      else if (mins <= WEEK_WINDOW_MINS) sevenDay = window;
      else thirtyDay = window;
    }
    if (used >= 100) {
      exhausted = true;
      if (resetsAt !== '') resets.push(resetsAt);
    }
  }
  if (fiveHour === null && sevenDay === null && thirtyDay === null && !exhausted) return null;
  const resetsAt = resets.sort().at(-1);
  return {
    limits: { fiveHour, sevenDay, ...(thirtyDay === null ? {} : { thirtyDay }), observedAt },
    exhausted,
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

/** Short `codex app-server` sessions in the sandbox: no task text, no code, no model. */
export class CodexAccount {
  private renewing: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly sandbox: ProcessSandbox,
    private readonly authFile: string,
  ) {}

  async limits(signal?: AbortSignal): Promise<Reply> {
    return this.call('account/rateLimits/read', undefined, false, signal);
  }

  version(signal?: AbortSignal): Promise<VersionReply> {
    return sandboxedVersion(this.sandbox, CODEX_COMMAND, CODEX_ENV, signal);
  }

  /** Who is logged in. Reads the login file only; the token is not refreshed. */
  async account(signal?: AbortSignal): Promise<Reply> {
    return this.call('account/read', { refreshToken: false }, false, signal);
  }

  /** The only time the login file is writable. One renewal at a time: the token rotates. */
  async renew(signal?: AbortSignal): Promise<boolean> {
    const next = this.renewing.then(async () => {
      // Never stopped midway: codex rewrites the login file in place after the token has rotated.
      if (signal?.aborted) return false;
      const reply = await this.call('account/read', { refreshToken: true }, true);
      return reply.status === 'ok' && record(reply.result)['account'] != null;
    });
    this.renewing = next.catch(() => {});
    return next;
  }

  private async call(
    method: string,
    params: unknown,
    writable: boolean,
    signal?: AbortSignal,
  ): Promise<Reply> {
    const failed = (detail: string): Reply => ({
      status: 'error',
      detail: scrub(detail).slice(0, 500),
    });
    const launch = await this.startAppServer(writable, signal).catch((error: unknown) => ({
      status: 'unavailable' as const,
      reason: (error as Error).message,
    }));
    if (launch.status !== 'ok') return failed(launch.reason);
    const { process: child } = launch;
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    let reply: Reply | undefined;
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-2000)));
    createInterface({ input: child.stdout }).on('line', (line) => {
      let message: Record<string, unknown>;
      try {
        message = record(JSON.parse(line));
      } catch {
        return;
      }
      if (message['id'] === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method, ...(params === undefined ? {} : { params }) });
      } else if (message['id'] === 2) {
        const error = message['error'];
        reply =
          error === undefined
            ? { status: 'ok', result: message['result'] }
            : failed(String(record(error)['message']));
        child.kill();
      }
    });
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'review', version: '1' } },
    });
    await child.done;
    return reply ?? failed(stderr.trim() || 'codex app-server gave no answer');
  }

  private startAppServer(writable: boolean, signal?: AbortSignal) {
    return this.sandbox.start({
      command: CODEX_COMMAND,
      args: ['app-server'],
      cwd: '/tmp',
      env: CODEX_ENV,
      mounts: [authMount(this.authFile, writable)],
      allowHosts: CODEX_HOSTS,
      timeoutMs: APP_SERVER_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    });
  }
}

export const isLoginError = (reply: Reply): boolean =>
  reply.status === 'error' && LOGIN_EXPIRED.test(reply.detail);
