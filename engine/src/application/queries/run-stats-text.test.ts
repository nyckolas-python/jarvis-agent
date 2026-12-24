import { describe, expect, it } from 'vitest';
import { hoursBetween, roundUsd, statText } from './run-stats-text.js';

describe('statText (ADR-0034)', () => {
  it.each([
    ['ghp_' + 'a'.repeat(36)],
    ['ATATT3' + 'd'.repeat(30)],
    ['ATCTT3' + 'e'.repeat(30)],
    ['github_pat_' + 'B'.repeat(30)],
    ['sk-ant-' + 'c'.repeat(40)],
    ['xoxb-1234567890-abcdef'],
    ['AKIA' + 'ABCDEFGHIJKLMNOP'],
    ['Bearer abc.def.ghi123'],
    ['e3'.repeat(24)],
  ])('masks %s', (secret) => {
    const out = statText(`before ${secret} after`, 200);
    expect(out).not.toContain(secret);
    expect(out).toBe('before [masked] after');
  });

  it('keeps a long path readable', () => {
    const path = 'engine/src/application/queries/get-task-stats.test.ts failed';
    expect(statText(path, 200)).toBe(path);
  });

  it('keeps short ordinary text and puts it on one line', () => {
    expect(statText('Which CI check\n  should   I skip?', 200)).toBe(
      'Which CI check should I skip?',
    );
  });

  it('cuts at the limit with an ellipsis, after masking', () => {
    const out = statText(`${'x'.repeat(10)} ghp_${'z'.repeat(36)}`, 15);
    expect(out).toHaveLength(15);
    expect(out.endsWith('…')).toBe(true);
    expect(out).not.toContain('ghp_');
  });
});

describe('rounding', () => {
  it('rounds hours to 0.1 and cost to cents', () => {
    expect(hoursBetween('2026-12-18T09:00:00Z', '2026-12-18T18:31:00Z')).toBe(9.5);
    expect(roundUsd(7.899)).toBe(7.9);
  });
});
