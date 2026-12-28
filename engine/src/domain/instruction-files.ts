/** Files an agent CLI takes orders from. A branch that changes one needs the owner's permission. */
const NAMES: ReadonlySet<string> = new Set(['agents.md', 'claude.md', 'gemini.md']);
const DIRECTORIES: ReadonlySet<string> = new Set(['.agents', '.agent', '.gemini']);

/** `path` is relative to the repository root, `/`-separated, as git prints it. */
export function isInstructionFile(path: string): boolean {
  const parts = path.toLowerCase().split('/');
  return NAMES.has(parts.at(-1) ?? '') || parts.some((part) => DIRECTORIES.has(part));
}
