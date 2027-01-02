import type { ConnectionOutcome } from '../../application/ports/connection-checks.js';
import type { VersionReply } from '../sandbox/version.js';
import { detail, type Probe } from './probe.js';

/** One budget for a whole probe, below the deadline of a check: a slow answer is a warning. */
const BUDGET_MS = 8000;

export interface CodexLogin {
  /** Why the login cannot be read at all, such as a missing sandbox; null when it can. */
  unavailable(): Promise<string | null>;
  hasLogin(): Promise<boolean>;
  /** `codex --version`, run in the sandbox. */
  version(signal: AbortSignal): Promise<VersionReply>;
  /** `account/read` of the app-server without a token refresh. */
  account(
    signal: AbortSignal,
  ): Promise<{ readonly status: 'ok'; readonly result: unknown } | { readonly status: 'error' }>;
}

export interface AgyLoginCheck {
  unavailable(): Promise<string | null>;
  hasLogin(): Promise<boolean>;
  /** `agy --version`, run in the sandbox. */
  version(signal: AbortSignal): Promise<VersionReply>;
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

/** The version line of the card, or the outcome that ends the probe. */
function versionDetails(
  reply: VersionReply,
  command: string,
  install: string,
): { readonly details: Details } | { readonly failed: ConnectionOutcome } {
  if (reply.status === 'missing') {
    return { failed: outcome('not_configured', `Cannot run "${command}". ${install}`, []) };
  }
  if (reply.status === 'failed') {
    return { failed: outcome('warning', `"${command} --version" did not answer`, []) };
  }
  return { details: [detail('Version', reply.version)] };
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
export function codexCliProbe(login: CodexLogin): Probe {
  return within(async (signal) => {
    const loggedOut = (details: Details) =>
      outcome('not_configured', 'Not logged in. Run `codex login`.', details);
    const reason = await login.unavailable();
    // Without a sandbox nothing of the CLI runs, not even for its version.
    if (reason !== null) {
      if (!(await login.hasLogin())) return loggedOut([]);
      return outcome('warning', `Login not checked: ${reason}`, []);
    }
    const found = versionDetails(
      await login.version(signal),
      'codex',
      'Install it with `npm i -g @openai/codex`, then run `codex login`.',
    );
    if ('failed' in found) return found.failed;
    const { details } = found;
    if (!(await login.hasLogin())) return loggedOut(details);
    const reply = await login.account(signal);
    if (reply.status !== 'ok') {
      return outcome('warning', 'Login not checked: codex gave no usable answer', details);
    }
    const account = record(record(reply.result)['account']);
    const type = account['type'];
    if (typeof type !== 'string') return loggedOut(details);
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
export function agyCliProbe(login: AgyLoginCheck): Probe {
  return within(async (signal) => {
    const loggedOut = (details: Details) =>
      outcome('not_configured', 'Not logged in. Run `agy login`.', details);
    const reason = await login.unavailable();
    if (reason !== null) {
      if (!(await login.hasLogin())) return loggedOut([]);
      return outcome('warning', `Login not checked: ${reason}`, []);
    }
    const found = versionDetails(
      await login.version(signal),
      'agy',
      'Install the Antigravity CLI on the engine machine, then run `agy login`.',
    );
    if ('failed' in found) return found.failed;
    const { details } = found;
    if (!(await login.hasLogin())) return loggedOut(details);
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
