import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ProcessSandbox,
  SandboxAvailability,
  SandboxMount,
  SandboxRequest,
} from '../../application/ports/process-sandbox.js';
import { gitMounts } from '../codex/codex-executor-sandbox.js';
import { SANDBOX_DIR } from '../sandbox/bwrap-args.js';
import { CUSTOMIZATION_DIRS } from './agy-policy.js';
import {
  AGY_COMMAND,
  AGY_ENV,
  AGY_HOSTS,
  hasLogin,
  markerMount,
  TOKEN_FILE,
  type AgyLogin,
} from './agy-sandbox.js';

/**
 * Package installs, as for codex; git hosts stay out, so nothing can be pushed. A run works without
 * `www.googleapis.com`, which serves far more than agy (Drive included); only `agy usage` needs it.
 */
export const EXECUTOR_HOSTS = [
  ...AGY_HOSTS.filter((host) => host !== 'www.googleapis.com'),
  'registry.npmjs.org',
];
/** The permission protocol was observed on these; another version may act without asking. */
export const VERIFIED_AGY_VERSIONS: readonly string[] = ['1.6.4'];

const BRIDGE = fileURLToPath(new URL('./mcp-bridge.mjs', import.meta.url));
const SOCKET_DIR = `${SANDBOX_DIR}/mcp`;
const CLI_DIR = `${AGY_ENV.HOME}/.gemini/antigravity-cli`;

export const SOCKET_NAME = 'mcp.sock';
/** How agy starts the engine's tool server, inside the sandbox. */
export const TOOL_BRIDGE = {
  command: `${SANDBOX_DIR}/node`,
  args: [`${SANDBOX_DIR}/bridge.mjs`, `${SOCKET_DIR}/${SOCKET_NAME}`],
};

export interface AgyExecutorSandboxInput {
  readonly cwd: string;
  /** A research run reads the code and changes none of it. */
  readonly readOnlyWorktree: boolean;
  readonly artifactsDir?: string;
  /** Agy's data of this task, its sessions included: the only part of its home that outlives a run. */
  readonly stateDir: string;
  /** An engine-owned directory of this run, not mounted as a whole. */
  readonly scratchDir: string;
  /** Holds the tool server's socket. */
  readonly socketDir: string;
  readonly skillDirs: readonly string[];
  readonly login: AgyLogin;
  readonly timeoutMs: number;
}

const statOf = (path: string) => lstat(path).catch(() => null);

/** Every customization folder below `dir`. A link or a file there cannot be masked, so no run. */
async function customizationDirs(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (CUSTOMIZATION_DIRS.includes(entry.name)) {
      if (!entry.isDirectory()) throw new Error(`${path} is not a directory`);
      found.push(path);
    } else if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') {
      found.push(...(await customizationDirs(path)));
    }
  }
  return found;
}

/** The root ones are masked even when absent, so agy cannot create them. */
async function maskedDirs(cwd: string): Promise<string[]> {
  const root = CUSTOMIZATION_DIRS.map((name) => join(cwd, name));
  for (const path of root) {
    const found = await statOf(path);
    if (found === null) await mkdir(path);
    else if (!found.isDirectory()) throw new Error(`${path} is not a directory`);
  }
  const below = await customizationDirs(cwd);
  return [...root, ...below.filter((path) => !root.includes(path))];
}

async function checksDir(artifactsDir: string): Promise<string> {
  const dir = join(artifactsDir, 'checks');
  await mkdir(dir, { recursive: true });
  return dir;
}

export const tokenCopy = (stateDir: string): string => join(stateDir, TOKEN_FILE);

/** ADR-0039: what an agy executor run sees. Later mounts lie over earlier ones. */
export async function executorRequest(input: AgyExecutorSandboxInput): Promise<SandboxRequest> {
  const { cwd, artifactsDir, stateDir, scratchDir } = input;
  const emptyDir = join(scratchDir, 'empty');
  const settings = join(scratchDir, 'settings.json');
  await mkdir(emptyDir, { recursive: true });
  await writeFile(
    settings,
    JSON.stringify({
      toolPermission: 'strict',
      allowNonWorkspaceAccess: false,
      trustedWorkspaces: [cwd],
    }),
  );
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  // Agy writes this folder: whatever it left under these names (a link above all) goes first.
  for (const path of [tokenCopy(stateDir), join(stateDir, 'settings.json')]) {
    await rm(path, { recursive: true, force: true });
  }
  await copyFile(input.login.token, tokenCopy(stateDir), constants.COPYFILE_EXCL);
  const masks: SandboxMount[] = (await maskedDirs(cwd)).map((target) => ({
    source: emptyDir,
    target,
  }));
  return {
    command: AGY_COMMAND,
    args: ['acp'],
    cwd,
    env: AGY_ENV,
    mounts: [
      { source: cwd, writable: !input.readOnlyWorktree },
      // `checks/` read-only over it: the engine writes logs there and must not follow a planted link.
      ...(artifactsDir === undefined
        ? []
        : [{ source: artifactsDir, writable: true }, { source: await checksDir(artifactsDir) }]),
      ...(await gitMounts(cwd)),
      ...masks,
      ...input.skillDirs.map((source) => ({ source })),
      { source: stateDir, target: CLI_DIR, writable: true },
      { source: settings, target: `${CLI_DIR}/settings.json` },
      markerMount(input.login),
      { source: input.socketDir, target: SOCKET_DIR },
      { source: BRIDGE, target: `${SANDBOX_DIR}/bridge.mjs` },
    ],
    allowHosts: EXECUTOR_HOSTS,
    timeoutMs: input.timeoutMs,
  };
}

/** Whether the owner may pick agy, and if not, why. */
export async function agyAvailability(
  sandbox: ProcessSandbox,
  login: AgyLogin,
): Promise<SandboxAvailability> {
  const no = (reason: string): SandboxAvailability => ({ available: false, reason });
  const isolated = await sandbox.availability();
  if (!isolated.available) return isolated;
  if (!(await hasLogin(login))) return no('agy is not logged in; run `agy login`');
  const launch = await sandbox.start({
    command: AGY_COMMAND,
    args: ['--version'],
    cwd: '/tmp',
    env: AGY_ENV,
    mounts: [],
    allowHosts: [],
    timeoutMs: 30_000,
  });
  if (launch.status !== 'ok') return no(launch.reason);
  let stdout = '';
  launch.process.stdout.on('data', (chunk: Buffer) => (stdout = (stdout + chunk).slice(-200)));
  launch.process.stderr.on('data', () => {});
  launch.process.stdin.end();
  await launch.process.done;
  const version = stdout.trim();
  return VERIFIED_AGY_VERSIONS.includes(version)
    ? { available: true }
    : no(`agy ${version || 'of an unknown version'} is not a verified version`);
}
