import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/** The submodule paths of the index. Reading the index does not enter them. */
export const gitlinksOf = (lsFiles: string): string[] =>
  lsFiles
    .split('\0')
    .filter((line) => line.startsWith('160000 '))
    .map((line) => line.slice(line.indexOf('\t') + 1));

/** Arguments of `git ls-files` that `gitlinksOf` reads. */
export const LIST_INDEX = ['ls-files', '--stage', '-z'] as const;

/**
 * For a sandboxed executor, whose files git must not be pointed at: the submodule folders that hold
 * anything. The engine never fills them, so something there is work that git was not asked about.
 */
export async function populated(cwd: string, paths: readonly string[]): Promise<string[]> {
  const found = await Promise.all(
    paths.map(async (path) => {
      const entry = await lstat(join(cwd, path)).catch(() => null);
      if (entry === null) return null;
      return !entry.isDirectory() || (await readdir(join(cwd, path))).length > 0 ? path : null;
    }),
  );
  return found.filter((path) => path !== null);
}
