import { posix } from 'node:path';
import { isInstructionFile } from '../../domain/index.js';

/** The links of one git tree: path of the link → its target as stored. */
export type TreeLinks = ReadonlyMap<string, string>;

/** A link chain longer than this is not one a repository keeps by accident. */
const MAX_GUARDED_PATHS = 1000;
/** The kernel's own limit: past it the open fails with ELOOP. */
const MAX_LINK_HOPS = 40;

const under = (path: string, dir: string): boolean =>
  dir === '.' || path === dir || path.startsWith(`${dir}/`);

/**
 * Where a link of the tree leads, resolved one segment at a time as the filesystem does it: `..`
 * after a linked directory leaves the directory the link points at, not the one holding the link.
 * `through` is every link passed on the way. `path` is null when nothing in the repository is reached.
 */
function resolveLink(links: TreeLinks, link: string): { path: string | null; through: string[] } {
  const through: string[] = [];
  const parts = link.split('/');
  const resolved = parts.slice(0, -1);
  const pending = parts.slice(-1);
  let hops = 0;
  for (let segment = pending.shift(); segment !== undefined; segment = pending.shift()) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (resolved.pop() === undefined) return { path: null, through };
      continue;
    }
    const candidate = [...resolved, segment].join('/');
    const target = links.get(candidate);
    if (target === undefined) {
      resolved.push(segment);
      continue;
    }
    through.push(candidate);
    hops += 1;
    // An absolute target points outside what the tree can say anything about.
    if (hops > MAX_LINK_HOPS || target.startsWith('/')) return { path: null, through };
    pending.unshift(...target.split('/'));
  }
  return { path: posix.join('.', ...resolved), through };
}

/**
 * Whether a path holds what an instruction file leads to: through chains of links, links to a
 * directory and links on the way to the target. Each tree is resolved on its own.
 */
export function guardedByLinks(trees: readonly TreeLinks[]): (path: string) => boolean {
  const guarded = new Set<string>();
  const guard = (path: string): void => {
    // Fail closed: the caller answers that the change cannot be judged.
    if (!guarded.has(path) && guarded.size >= MAX_GUARDED_PATHS) {
      throw new Error('too many linked instruction files');
    }
    guarded.add(path);
  };
  for (const links of trees) {
    const queue = [...links.keys()].filter(isInstructionFile);
    const seen = new Set<string>();
    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      if (seen.has(next)) continue;
      seen.add(next);
      const { path, through } = resolveLink(links, next);
      // The instruction link itself is judged by its name.
      through.filter((link) => link !== next).forEach(guard);
      if (path === null) continue;
      guard(path);
      queue.push(...[...links.keys()].filter((link) => under(link, path)));
    }
  }
  return (path) => [...guarded].some((dir) => under(path, dir));
}
