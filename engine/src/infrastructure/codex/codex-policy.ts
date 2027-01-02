import { resolve, sep } from 'node:path';

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The worker's deny rules, which codex does not know. Matching the text of a command can be
 * avoided; what holds is the sandbox (no git host, no tokens, a read-only git directory).
 */
export function deniedCommand(command: string, baseBranches: readonly string[]): boolean {
  const bases = ['main', 'master', ...baseBranches].map(escape).join('|');
  return [
    /\bgit\b[^;&|\n]*\spush\b/,
    /(^|[\s;&|('"/])gh(\s|$)/,
    /\bgit\b[^;&|\n]*\s(?:reset\s[^;&|\n]*--hard|clean\b|branch\s[^;&|\n]*-[dD]\b)/,
    new RegExp(`\\bgit\\b[^;&|\\n]*\\s(?:checkout|switch)\\s+(?:${bases})(?![\\w./-])`),
    /\brm\s+(?:-\S+\s+)*(?:-\w*[rR]|--recursive)/,
    /(^|[\s;&|('"])sudo\s/,
    /\bchmod\s+(?:-\S+\s+)*777\b/,
    /\b(?:curl|wget)\b[^\n]*\|\s*(?:ba|z)?sh\b/,
    /\.jarvis\/\.env|codex\/auth\.json/,
  ].some((rule) => rule.test(command));
}

const inside = (dir: string, path: string) => path === dir || path.startsWith(dir + sep);

export type ChangeVerdict = 'accept' | 'decline' | 'ask';

/** No paths, or one outside the writable folders, is the owner's call. */
export function judgeChange(
  paths: readonly string[],
  cwd: string,
  writable: readonly string[],
): ChangeVerdict {
  const full = paths.map((path) => resolve(cwd, path));
  if (full.some((path) => path.split(sep).some((part) => part === '.git' || part === '.codex'))) {
    // A worktree may itself live under such a name; only what is below it counts.
    const below = full.map((path) => (inside(cwd, path) ? path.slice(cwd.length) : path));
    if (below.some((path) => /(^|\/)\.(git|codex)(\/|$)/.test(path))) return 'decline';
  }
  const all = full.length > 0 && full.every((path) => writable.some((dir) => inside(dir, path)));
  return all ? 'accept' : 'ask';
}
