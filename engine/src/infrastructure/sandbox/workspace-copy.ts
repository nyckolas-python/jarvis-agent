import { execFile } from 'node:child_process';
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
 * engine clone's config, nothing untracked. `destination` must not exist or be empty.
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
  return head;
}
