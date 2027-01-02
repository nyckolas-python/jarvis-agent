import type { ConnectionOutcome } from '../../application/ports/connection-checks.js';
import type { Exec } from './exec.js';
import { detail, type Probe } from './probe.js';

const VERSION_TIMEOUT_MS = 3000;
/** One budget for a whole probe, below the deadline of a check: a slow answer is a warning. */
const BUDGET_MS = 8000;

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

type Version = { readonly version: string } | { readonly failed: ConnectionOutcome };

async function versionOf(exec: Exec, command: string, install: string): Promise<Version> {
  const found = await exec(command, ['--version'], { timeoutMs: VERSION_TIMEOUT_MS }).catch(
    (error: unknown) => (record(error)['code'] === 'ENOENT' ? 'missing' : null),
  );
  if (found === 'missing') {
    return { failed: outcome('not_configured', `Cannot run "${command}". ${install}`, []) };
  }
  if (found === null || found.exitCode !== 0) {
    return { failed: outcome('warning', `"${command} --version" did not answer`, []) };
  }
  return { version: found.stdout.trim().split('\n').at(-1) ?? 'unknown' };
}

const within = (probe: (signal: AbortSignal) => Promise<ConnectionOutcome>): Probe => {
  return async () => {
    const signal = AbortSignal.timeout(BUDGET_MS);
    const late = new Promise<ConnectionOutcome>((resolve) => {
      signal.addEventListener('abort', () =>
        resolve(outcome('warning', 'Login not checked: no answer in time', [])),
      );
    });
    return Promise.race([probe(signal), late]);
  };
};

/** Codex CLI: installed, logged in, and how. Spends no tokens and never refreshes the login. */
export function codexCliProbe(exec: Exec, login: CodexLogin): Probe {
  return within(async (signal) => {
    const found = await versionOf(
      exec,
      'codex',
      'Install it with `npm i -g @openai/codex`, then run `codex login`.',
    );
    if ('failed' in found) return found.failed;
    const details = [detail('Version', found.version)];
    const loggedOut = outcome('not_configured', 'Not logged in. Run `codex login`.', details);
    if (!(await login.hasLogin())) return loggedOut;
    const reason = await login.unavailable();
    if (reason !== null) return outcome('warning', `Login not checked: ${reason}`, details);
    const reply = await login.account(signal);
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
  });
}

/** Antigravity CLI: it reports no login method, plan or expiry, only whether the login works. */
export function agyCliProbe(exec: Exec, login: AgyLoginCheck): Probe {
  return within(async (signal) => {
    const found = await versionOf(
      exec,
      'agy',
      'Install the Antigravity CLI on the engine machine, then run `agy login`.',
    );
    if ('failed' in found) return found.failed;
    const details = [detail('Version', found.version)];
    if (!(await login.hasLogin())) {
      return outcome('not_configured', 'Not logged in. Run `agy login`.', details);
    }
    const reason = await login.unavailable();
    if (reason !== null) return outcome('warning', `Login not checked: ${reason}`, details);
    const reply = await login.usage(signal);
    if (reply.status === 'ok') return outcome('ok', 'Logged in', details);
    return outcome(
      'warning',
      reply.expired
        ? 'The token needs a refresh: the next agy run does it, or run `agy login`.'
        : 'Login not checked: agy gave no usable answer',
      details,
    );
  });
}
