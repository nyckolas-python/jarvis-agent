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

export { scrub, scrubDeep } from '../sandbox/scrub.js';
