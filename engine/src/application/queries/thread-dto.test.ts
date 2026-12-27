import { describe, expect, it } from 'vitest';
import { createTask, createThread } from '../../domain/index.js';
import { toThreadDto } from './thread-dto.js';

const AT = '2026-01-01T10:00:00.000Z';
const thread = createThread({ id: 'th-1', title: 'Add login', at: AT });
const task = createTask({
  id: 'T-1',
  threadId: 'th-1',
  title: 'Add login',
  branch: 'jarvis/T-1',
  at: AT,
});
const none = new Set<string>();
const dflt = { owner: 'acme', name: 'app' };

describe('toThreadDto repo and branch', () => {
  it('formats the target repo as owner/name and prefers it over the default', () => {
    const dto = toThreadDto(
      thread,
      { ...task, targetRepo: { owner: 'other', name: 'lib' } },
      false,
      none,
      dflt,
    );
    expect(dto).toMatchObject({ repo: 'other/lib', branch: 'jarvis/T-1' });
  });

  it('uses the default repo when the task has no target repo', () => {
    expect(toThreadDto(thread, task, false, none, dflt).repo).toBe('acme/app');
  });

  it('is null when neither the task nor the configuration names a repo', () => {
    expect(toThreadDto(thread, task, false, none, null)).toMatchObject({
      repo: null,
      branch: 'jarvis/T-1',
    });
  });

  it('is null for both without a task, whatever the default', () => {
    expect(toThreadDto(thread, null, false, none, dflt)).toMatchObject({
      repo: null,
      branch: null,
    });
  });
});
