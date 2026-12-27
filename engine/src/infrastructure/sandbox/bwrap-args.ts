import { isAbsolute, resolve, sep } from 'node:path';
import type { SandboxMount, SandboxRequest } from '../../application/ports/process-sandbox.js';

export const SANDBOX_DIR = '/run/sandbox';
export const SANDBOX_NODE = `${SANDBOX_DIR}/node`;
export const SANDBOX_FORWARDER = `${SANDBOX_DIR}/forwarder.mjs`;
export const SANDBOX_NET_DIR = `${SANDBOX_DIR}/net`;

export interface SandboxLimits {
  /** `512m`, `2g`. */
  readonly memory: string;
  readonly cpus: number;
  readonly pids: number;
}

export interface ProtectedPath {
  readonly path: string;
  /** Directories below `path` that may still be mounted (the task artifacts). */
  readonly except?: readonly string[];
}

const SECRET_NAME =
  /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY|_KEY$|DATABASE_URL|SSH_AUTH_SOCK|ASKPASS)|^(GH|GITHUB|BITBUCKET|ANTHROPIC)_/i;
// GitHub, Atlassian, GitLab, OpenAI/Anthropic and Google key shapes, under any name.
const SECRET_VALUE =
  /\b(gh[pousr]_[A-Za-z0-9]{16,}|github_pat_\w{20,}|glpat-[\w-]{16,}|ATATT[\w-]{16,}|sk-[\w-]{16,}|AIza[\w-]{30,})/;
/** A URL with a user part, with or without a password. */
const URL_LOGIN = /:\/\/[^/\s]+@/;

/** Git tokens and API keys never enter the sandbox: the login is a mounted file, not a variable. */
export function assertNoSecrets(env: Readonly<Record<string, string>>): void {
  for (const [name, value] of Object.entries(env)) {
    if (SECRET_NAME.test(name) || SECRET_VALUE.test(value) || URL_LOGIN.test(value)) {
      throw new Error(`the sandbox refuses the variable ${name}: it looks like a credential`);
    }
  }
}

const contains = (parent: string, child: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/** `sources` are real paths (symlinks resolved), so a link cannot smuggle a protected one in. */
export function assertAllowedMounts(
  sources: readonly string[],
  protectedPaths: readonly ProtectedPath[],
): void {
  for (const source of sources) {
    for (const { path, except = [] } of protectedPaths) {
      const excepted = except.some((dir) => source !== dir && contains(dir, source));
      if (contains(source, path) || (contains(path, source) && !excepted)) {
        throw new Error(`the sandbox refuses to mount ${source}: it exposes ${path}`);
      }
    }
  }
}

const SYSTEM_PATHS = [
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  // Never the whole of /etc: it holds the engine's secrets and server config.
  '/etc/ssl',
  '/etc/ca-certificates',
  '/etc/alternatives',
  '/etc/ld.so.cache',
  '/etc/passwd',
  '/etc/group',
  '/etc/nsswitch.conf',
];

const absolute = (path: string): string => {
  if (!isAbsolute(path)) throw new Error(`the sandbox needs an absolute path, got ${path}`);
  return resolve(path);
};

export interface BwrapOptions {
  readonly nodeBinary: string;
  readonly forwarder: string;
  /** Host directory holding the proxy's socket. */
  readonly netDir: string;
}

export function bwrapArgs(
  request: Pick<SandboxRequest, 'command' | 'args' | 'cwd' | 'env'>,
  mounts: readonly SandboxMount[],
  options: BwrapOptions,
): string[] {
  const env = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/tmp',
    ...request.env,
  };
  return [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--clearenv',
    '--cap-drop',
    'ALL',
    ...SYSTEM_PATHS.flatMap((path) => ['--ro-bind-try', path, path]),
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--ro-bind',
    options.nodeBinary,
    SANDBOX_NODE,
    '--ro-bind',
    options.forwarder,
    SANDBOX_FORWARDER,
    '--ro-bind',
    options.netDir,
    SANDBOX_NET_DIR,
    ...mounts.flatMap((m) => [
      m.writable === true ? '--bind' : '--ro-bind',
      absolute(m.source),
      absolute(m.target ?? m.source),
    ]),
    '--remount-ro',
    '/',
    '--chdir',
    absolute(request.cwd),
    ...Object.entries(env).flatMap(([name, value]) => ['--setenv', name, value]),
    '--',
    SANDBOX_NODE,
    SANDBOX_FORWARDER,
    request.command,
    ...request.args,
  ];
}

/** A transient user scope is the one way to cap memory, CPU and processes without root. */
export function scopeArgs(limits: SandboxLimits): string[] {
  return [
    '--user',
    '--scope',
    '--quiet',
    '--collect',
    '-p',
    `MemoryMax=${limits.memory.toUpperCase()}`,
    '-p',
    'MemorySwapMax=0',
    // Over the limit the whole sandbox dies at once, with SIGKILL.
    '-p',
    'OOMPolicy=kill',
    '-p',
    `CPUQuota=${Math.round(limits.cpus * 100)}%`,
    '-p',
    `TasksMax=${limits.pids}`,
    '--',
  ];
}
