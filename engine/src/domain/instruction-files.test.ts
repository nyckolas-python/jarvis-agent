import { expect, it } from 'vitest';
import { isInstructionFile } from './instruction-files.js';

it('knows the instruction files at any depth', () => {
  for (const path of ['AGENTS.md', 'web/CLAUDE.md', 'a/b/GEMINI.md', '.agents/x', 'a/.gemini/y']) {
    expect(isInstructionFile(path), path).toBe(true);
  }
  expect(isInstructionFile('.agent')).toBe(true);
  for (const path of ['README.md', 'docs/agents.ts', 'my.agents/x', '.claude/settings.json']) {
    expect(isInstructionFile(path), path).toBe(false);
  }
});
