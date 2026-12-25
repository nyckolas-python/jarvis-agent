/** Names of the branches `build` tasks work on and publish. */

export type BranchType = 'feat' | 'fix';

const MAX_SLUG = 40;
/** A tracker key such as `ABC-123`. */
const KEY = /^[A-Za-z][A-Za-z0-9]{1,9}-\d+$/;
const CONVENTIONAL = /^(feat|fix)\/[A-Za-z0-9][A-Za-z0-9-]*$/;

export type BranchNameResult =
  { readonly ok: true; readonly branch: string } | { readonly ok: false; readonly reason: string };

export function branchName(input: {
  readonly taskId: string;
  readonly type?: BranchType;
  readonly slug?: string;
  readonly key?: string;
  /** The task's title and description: the only place a key may come from. */
  readonly text: string;
}): BranchNameResult {
  const { key } = input;
  if (key !== undefined && !(KEY.test(key) && mentions(input.text, key))) {
    return {
      ok: false,
      reason:
        `"${key}" is not a ticket key written in the task's title or description. ` +
        'Pass `key` only as it appears there, or leave it out; never make one up.',
    };
  }
  const slug = slugify(input.slug ?? '') || `task-${input.taskId.replace(/^T-/, '')}`;
  const name = key === undefined ? slug : `${key.toUpperCase()}-${slug}`;
  return { ok: true, branch: `${input.type ?? 'feat'}/${name}` };
}

/** May the engine push this task to `branch`? Its own naming, or the older `jarvis/<taskId>[-n]`. */
export function isPublishableBranch(branch: string, taskId: string, baseBranch: string): boolean {
  if (branch === baseBranch) return false;
  // The suffix is what a taken legacy name is renamed to.
  return new RegExp(`^jarvis/${taskId}(-\\d+)?$`).test(branch) || CONVENTIONAL.test(branch);
}

function mentions(text: string, key: string): boolean {
  // `KEY` has no regex metacharacters.
  return new RegExp(`(?<![A-Za-z0-9])${key}(?![0-9A-Za-z])`, 'i').test(text);
}

function slugify(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, MAX_SLUG)
    .replace(/-+$/, '');
}
