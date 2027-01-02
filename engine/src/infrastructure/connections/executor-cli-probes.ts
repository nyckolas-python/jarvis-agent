import type { ConnectionOutcome } from '../../application/ports/connection-checks.js';
import type { Exec } from './exec.js';
import { detail, type Probe } from './probe.js';

const VERSION_TIMEOUT_MS = 5000;
/** Shorter than the deadline of a check, so a slow answer is a warning and not a failed check. */
const LOGIN_TIMEOUT_MS = 7000;

export interface CodexLogin {
  /** Why the login cannot be read at all, such as a missing sandbox; null when it can. */
  unavailable(): Promise<string | null>;
  hasLogin(): Promise<boolean>;
  /** `account/read` of the app-server without a token refresh. */
  account(
    signal: AbortSignal,
  ): Promise<{ readonly status: 'ok'; readonly result: unknown } | { readonly status: 'error' }>;
}

export interface AgyLoginCheck {
  unavailable(): Promise<string | null>;
  hasLogin(): Promise<boolean>;
  /** `agy usage` over a read-only token: agy has no command that reports the login. */
  usage(
    signal: AbortSignal,
  ): Promise<{ readonly status: 'ok' } | { readonly status: 'error'; readonly expired: boolean }>;
}

type Details = ConnectionOutcome['details'];

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

const outcome = (
  status: ConnectionOutcome['status'],
  summary: string,
  details: Details,
): ConnectionOutcome => ({ status, summary, details });

async function versionOf(exec: Exec, command: string): Promise<string | null> {
  const found = await exec(command, ['--version'], { timeoutMs: VERSION_TIMEOUT_MS }).catch(
    () => null,
  );
  if (found === null || found.exitCode !== 0) return null;
  return found.stdout.trim().split('\n').at(-1) ?? 'unknown';
}

const missing = (command: string): ConnectionOutcome =>
  outcome('not_configured', `Cannot run "${command}". Install it on the engine machine.`, []);

/** Codex CLI: installed, logged in, and how. Spends no tokens and never refreshes the login. */
export function codexCliProbe(exec: Exec, login: CodexLogin): Probe {
  return async () => {
    const version = await versionOf(exec, 'codex');
    if (version === null) return missing('codex');
    const details = [detail('Version', version)];
    const loggedOut = outcome('not_configured', 'Not logged in. Run `codex login`.', details);
    if (!(await login.hasLogin())) return loggedOut;
    const reason = await login.unavailable();
    if (reason !== null) return outcome('warning', `Login not checked: ${reason}`, details);
    const reply = await login.account(AbortSignal.timeout(LOGIN_TIMEOUT_MS));
    if (reply.status !== 'ok') {
      return outcome('warning', 'Login not checked: codex gave no usable answer', details);
    }
    const account = record(record(reply.result)['account']);
    const type = account['type'];
    if (typeof type !== 'string') return loggedOut;
    if (type !== 'chatgpt') {
      return outcome(
        'failed',
        'Logged in with an API key, not a ChatGPT subscription: runs would be billed to the API. Run `codex login`.',
        [...details, detail('Login', 'API key')],
      );
    }
    const raw = account['planType'];
    const plan =
      typeof raw === 'string' && /^[a-z_ ]{1,30}$/i.test(raw)
        ? raw.charAt(0).toUpperCase() + raw.slice(1)
        : null;
    return outcome('ok', plan === null ? 'Logged in' : `Logged in · ${plan}`, [
      ...details,
      detail('Login', 'ChatGPT'),
      ...(plan === null ? [] : [detail('Plan', plan)]),
    ]);
  };
}

/** Antigravity CLI: it reports no login method, plan or expiry, only whether the login works. */
export function agyCliProbe(exec: Exec, login: AgyLoginCheck): Probe {
  return async () => {
    const version = await versionOf(exec, 'agy');
    if (version === null) return missing('agy');
    const details = [detail('Version', version)];
    if (!(await login.hasLogin())) {
      return outcome('not_configured', 'Not logged in. Run `agy login`.', details);
    }
    const reason = await login.unavailable();
    if (reason !== null) return outcome('warning', `Login not checked: ${reason}`, details);
    const reply = await login.usage(AbortSignal.timeout(LOGIN_TIMEOUT_MS));
    if (reply.status === 'ok') return outcome('ok', 'Logged in', details);
    return outcome(
      'warning',
      reply.expired
        ? 'The token needs a refresh: the next agy run does it, or run `agy login`.'
        : 'Login not checked: agy gave no usable answer',
      details,
    );
  };
}
