import { lstat, mkdir, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { SandboxMount, SandboxRequest } from '../../application/ports/process-sandbox.js';
import { authMount, CODEX_COMMAND, CODEX_ENV, CODEX_HOSTS } from './codex-sandbox.js';

/** Package installs (owner decision D4); git hosts stay out, so nothing can be pushed. */
export const EXECUTOR_HOSTS = [...CODEX_HOSTS, 'registry.npmjs.org'];

export interface ExecutorSandboxInput {
  readonly cwd: string;
  /** A research run reads the code and changes none of it. */
  readonly readOnlyWorktree: boolean;
  readonly artifactsDir?: string;
  /** Codex's session files of this task: the only part of its home that outlives a run. */
  readonly sessionsDir: string;
  /** An empty directory the engine owns, laid over every `.codex/`. */
  readonly emptyDir: string;
  readonly skillDirs: readonly string[];
  readonly authFile: string;
  readonly timeoutMs: number;
}

const statOf = (path: string) => lstat(path).catch(() => null);

/**
 * The git directories of a worktree, to be mounted read-only. A `.git` file that points anywhere
 * but into `<repo>/.git/worktrees/` is refused: it would choose what gets mounted.
 */
export async function gitMounts(cwd: string): Promise<SandboxMount[]> {
  const dotGit = join(cwd, '.git');
  const found = await statOf(dotGit);
  if (found === null) return [];
  if (found.isDirectory()) return [{ source: dotGit }];
  const pointer = /^gitdir: (.+)$/m.exec(await readFile(dotGit, 'utf8'))?.[1];
  const gitDir = pointer === undefined ? undefined : resolve(cwd, pointer.trim());
  const common = gitDir === undefined ? undefined : dirname(dirname(gitDir));
  if (!found.isFile() || common === undefined || basename(common) !== '.git') {
    throw new Error(`${dotGit} does not point to a git worktree`);
  }
  return [{ source: dotGit }, { source: common }];
}

/** Every `.codex` of the tree. A link or a file in that place cannot be masked, so no run. */
async function codexDirs(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.name === '.codex') {
      if (!entry.isDirectory()) throw new Error(`${path} is not a directory`);
      found.push(path);
    } else if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') {
      found.push(...(await codexDirs(path)));
    }
  }
  return found;
}

async function checksDir(artifactsDir: string): Promise<string> {
  const dir = join(artifactsDir, 'checks');
  await mkdir(dir, { recursive: true });
  return dir;
}

/** ADR-0039: what a codex executor run sees. Later mounts lie over earlier ones. */
export async function executorRequest(input: ExecutorSandboxInput): Promise<SandboxRequest> {
  const { cwd, artifactsDir, sessionsDir, emptyDir } = input;
  await mkdir(sessionsDir, { recursive: true });
  return {
    command: CODEX_COMMAND,
    args: ['app-server'],
    cwd,
    env: CODEX_ENV,
    mounts: [
      { source: cwd, writable: !input.readOnlyWorktree },
      // `checks/` read-only over it: the engine writes logs there and must not follow a planted link.
      ...(artifactsDir === undefined
        ? []
        : [{ source: artifactsDir, writable: true }, { source: await checksDir(artifactsDir) }]),
      ...(await gitMounts(cwd)),
      ...(await codexDirs(cwd)).map((target) => ({ source: emptyDir, target })),
      ...input.skillDirs.map((source) => ({ source })),
      // Writable: codex renews the login in place.
      authMount(input.authFile, true),
      { source: sessionsDir, target: `${CODEX_ENV.CODEX_HOME}/sessions`, writable: true },
    ],
    allowHosts: EXECUTOR_HOSTS,
    timeoutMs: input.timeoutMs,
  };
}
