import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isPublishableBranch } from '../../domain/index.js';
import { runGit } from './run-git.js';
import { gitlinksOf, LIST_INDEX } from './submodules.js';

export interface CommitRequest {
  readonly cwd: string;
  readonly taskId: string;
  readonly baseBranch: string;
  readonly message: string;
  /** Where `PATH` and `HOME` (the commit identity) come from. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Tests only: stands in for the scan, as when a repository appears after it. */
  readonly findNested?: (dir: string) => Promise<string | null>;
}

export type CommitResult =
  { readonly ok: true; readonly sha: string } | { readonly ok: false; readonly reason: string };

/** Nothing that names a program to run on a commit. */
const SAFE = [
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false',
  'core.attributesFile=/dev/null',
  'commit.gpgSign=false',
  'gc.auto=0',
  'maintenance.auto=false',
].flatMap((setting) => ['-c', setting]);

/** A repository inside the worktree has a config the sandbox could write, and git would obey it. */
async function nestedRepository(dir: string, top = true): Promise<string | null> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === '.git') {
      if (!top) return dir;
    } else if (entry.isDirectory()) {
      const found = await nestedRepository(join(dir, entry.name), false);
      if (found !== null) return found;
    }
  }
  return null;
}

/** ADR-0039: the engine commits for a sandboxed executor, whose git directory is read-only. */
export async function commitWorktree(request: CommitRequest): Promise<CommitResult> {
  const { cwd, taskId, baseBranch, message } = request;
  const env = {
    PATH: request.env['PATH'],
    HOME: request.env['HOME'],
    GIT_TERMINAL_PROMPT: '0',
  };
  const git = (...args: string[]) => runGit([...SAFE, ...args], { cwd, env });
  try {
    const nested = await (request.findNested ?? nestedRepository)(cwd);
    if (nested !== null) return { ok: false, reason: `a nested git repository at ${nested}` };
    const branch = (await git('symbolic-ref', '--short', 'HEAD')).trim();
    if (!isPublishableBranch(branch, taskId, baseBranch)) {
      return { ok: false, reason: `"${branch}" is not the task branch` };
    }
    // `git add` runs `git status` inside a submodule of the index, under the config found there, which
    // the sandbox can write. Naming them out keeps git from ever entering one.
    const links = gitlinksOf(await git(...LIST_INDEX));
    await git('add', '-A', '--', '.', ...links.map((path) => `:(exclude,literal)${path}`));
    // The engine's own folder is never part of the work.
    await git('reset', '-q', '--', '.jarvis');
    // A repository made after the scan above would be staged as a link, and git reads its config.
    const raw = await git('diff', '--cached', '--raw', '--no-ext-diff', '--ignore-submodules=none');
    if (/^:\d{6} 160000 /m.test(raw)) {
      await git('reset', '-q');
      return { ok: false, reason: 'a nested git repository was staged' };
    }
    const staged = await git('diff', '--cached', '--name-only', '--no-ext-diff');
    if (staged.trim() === '') return { ok: false, reason: 'nothing to commit' };
    await git('commit', '-q', '--no-verify', '-m', message);
    return { ok: true, sha: (await git('rev-parse', 'HEAD')).trim() };
  } catch (error) {
    return { ok: false, reason: (error as Error).message.slice(0, 500) };
  }
}
