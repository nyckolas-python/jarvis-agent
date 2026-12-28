import { execFile } from 'node:child_process';
import { appendFile, copyFile, lstat, mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

const git = async (args: readonly string[]): Promise<string> => {
  const { stdout } = await run('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  return stdout.trim();
};

/**
 * A repository of its own at the worktree's HEAD, for a sandboxed process: no remote, none of the
 * engine clone's config, nothing untracked but the clone's own `AGENTS.md`. `destination` must not exist or be empty.
 */
export async function copyWorkspace(worktree: string, destination: string): Promise<string> {
  const head = await git(['-C', worktree, 'rev-parse', 'HEAD']);
  // --no-local copies only reachable objects and never hardlinks into the engine's clone;
  // --single-branch keeps the other tasks' branches, which the clone shares, out of the copy.
  await git([
    'clone',
    '--quiet',
    '--no-local',
    '--single-branch',
    '--no-tags',
    '--template=',
    worktree,
    destination,
  ]);
  await git(['-C', destination, 'checkout', '--quiet', '--detach', head]);
  await git(['-C', destination, 'remote', 'remove', 'origin']);
  await addUntrackedInstructions(worktree, destination);
  return head;
}

const INSTRUCTIONS = 'AGENTS.md';

/**
 * A repository may keep its `AGENTS.md` out of git: the reviewer still needs the rules. It is
 * excluded in the copy, and a file the branch itself has is never overwritten.
 */
async function addUntrackedInstructions(worktree: string, destination: string): Promise<void> {
  const common = await git([
    '-C',
    worktree,
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  ]);
  if (basename(common) !== '.git') return;
  const root = await realpath(dirname(common));
  // A link that leads out of the clone would hand the reviewer a file of the machine.
  const source = await realpath(join(root, INSTRUCTIONS)).catch(() => null);
  if (source === null || !source.startsWith(root + sep)) return;
  const tracked = await git(['-C', root, 'ls-files', '--', INSTRUCTIONS]);
  const taken = await lstat(join(destination, INSTRUCTIONS)).then(
    () => true,
    () => false,
  );
  if (tracked !== '' || taken) return;
  await copyFile(source, join(destination, INSTRUCTIONS));
  await mkdir(join(destination, '.git', 'info'), { recursive: true });
  await appendFile(join(destination, '.git', 'info', 'exclude'), `/${INSTRUCTIONS}\n`);
}
