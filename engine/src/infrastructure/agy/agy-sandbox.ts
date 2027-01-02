import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SandboxMount } from '../../application/ports/process-sandbox.js';
import { EGRESS_PROFILES } from '../sandbox/profiles.js';

export const AGY_COMMAND = 'agy';
export const AGY_HOSTS = EGRESS_PROFILES.agy;

/** Agy's home inside the sandbox: it holds the two login files and nothing else of the owner's. */
const SANDBOX_HOME = '/tmp/agy';
export const AGY_ENV = {
  HOME: SANDBOX_HOME,
  // Without a bus address agy looks for another token file. Nothing listens here.
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent',
} as const;

export const TOKEN_FILE = 'antigravity-oauth-token-unified';
/** An empty file: it tells agy which of its token files is in use. */
const MARKER = 'antigravity-unified-session';

export interface AgyLogin {
  readonly token: string;
  readonly marker: string;
}

export const defaultLogin = (home = homedir()): AgyLogin => ({
  token: join(home, '.gemini', 'antigravity-cli', TOKEN_FILE),
  marker: join(home, '.gemini', MARKER),
});

/** The engine never opens the files: they are only mounted. */
export const hasLogin = (login: AgyLogin): Promise<boolean> =>
  Promise.all([access(login.token), access(login.marker)]).then(
    () => true,
    () => false,
  );

export const markerMount = (login: AgyLogin): SandboxMount => ({
  source: login.marker,
  target: `${SANDBOX_HOME}/.gemini/${MARKER}`,
});

export const loginMounts = (login: AgyLogin): SandboxMount[] => [
  { source: login.token, target: `${SANDBOX_HOME}/.gemini/antigravity-cli/${TOKEN_FILE}` },
  markerMount(login),
];

/** For a renewal: agy replaces the token by a rename, which needs the directory, not the file. */
export const renewalMounts = (login: AgyLogin, directory: string): SandboxMount[] => [
  { source: directory, target: `${SANDBOX_HOME}/.gemini/antigravity-cli`, writable: true },
  markerMount(login),
];

export const LOGIN_EXPIRED =
  /token (?:is |has )?expired|invalid_grant|unauthenticated|unauthorized|authentication (?:required|failed)|not (?:logged|signed) in|please sign ?in|(?:log|sign) ?in again/i;
export const QUOTA = /quota|resource.?exhausted|rate.?limit|usage limit|limit reached|\b429\b/i;
