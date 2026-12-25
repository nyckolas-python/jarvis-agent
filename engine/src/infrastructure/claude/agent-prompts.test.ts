import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) =>
  readFileSync(new URL(`../../../../agent/${path}`, import.meta.url), 'utf8');

describe('agent prompts', () => {
  it.each(['prompts/worker.md', 'prompts/worker.ui_check.md', 'agents/implementer.md'])(
    '%s forbids naming the tool in another repository',
    (path) => {
      const text = read(path).replace(/\s+/g, ' ');

      expect(text).toContain('never mention Jarvis, Claude, Anthropic, an AI agent');
      expect(text).toContain('pull request title, body and comments');
      expect(text).toContain('`jarvis-agent` repository itself');
    },
  );
});
