import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SandboxMount } from '../../application/ports/process-sandbox.js';

export const CODEX_COMMAND = 'codex';
/** The model service and the login service: the only hosts codex may reach (ADR-0039). */
export const CODEX_HOSTS = ['chatgpt.com', 'auth.openai.com'] as const;

/** Codex's home inside the sandbox: an empty directory that holds the login file and nothing else. */
const SANDBOX_HOME = '/tmp/codex';
export const CODEX_ENV = { HOME: '/tmp', CODEX_HOME: SANDBOX_HOME } as const;

export const defaultAuthFile = (): string => join(homedir(), '.codex', 'auth.json');

/** The engine never opens the file: it is only mounted. */
export const hasLogin = (authFile: string): Promise<boolean> =>
  access(authFile).then(
    () => true,
    () => false,
  );

export const authMount = (authFile: string, writable = false): SandboxMount => ({
  source: authFile,
  target: `${SANDBOX_HOME}/auth.json`,
  writable,
});

export const LOGIN_EXPIRED =
  /token (?:is |has )?expired|refresh[_ ]token|unauthorized|authentication required|not logged in|(?:log|sign) ?in again/i;

const TOKEN_LIKE: readonly RegExp[] = [
  /eyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*/g,
  /\b(?:sk|rt|sess)[-_][\w.-]{16,}/g,
  // A long opaque string with both cases and a digit; commit hashes and paths do not match.
  /\b(?=[\w-]*[a-z])(?=[\w-]*[A-Z])(?=[\w-]*\d)[\w-]{48,}/g,
];

/** Codex can read its own login file, so anything it says may carry a piece of it. */
export const scrub = (text: string): string =>
  TOKEN_LIKE.reduce((out, pattern) => out.replace(pattern, '[redacted]'), text);

export function scrubDeep(value: unknown): unknown {
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map(scrubDeep);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k), scrubDeep(v)]));
}
