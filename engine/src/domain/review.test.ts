import type { ReportedFinding, ReviewerAnswer } from '@jarvis/shared';
import { describe, expect, it } from 'vitest';
import { applyRound, checkConclusions, verdictOf, type ReviewFinding } from './review.js';

const report = (over: Partial<ReportedFinding> = {}): ReportedFinding => ({
  severity: 'must',
  category: 'logic',
  file: 'a.ts',
  startLine: 10,
  endLine: 12,
  description: 'off by one',
  ...over,
});

const answer = (answerOver: Partial<ReviewerAnswer> = {}): ReviewerAnswer => ({
  findings: [],
  conclusions: [],
  ...answerOver,
});

const round = (
  number: number,
  existing: readonly ReviewFinding[],
  spec: ReviewerAnswer,
  bugs: ReviewerAnswer,
) =>
  applyRound({
    taskId: 'T-1',
    number,
    existing,
    answers: [
      { role: 'spec', provider: 'claude', model: 'opus', answer: spec },
      { role: 'bugs', provider: 'claude', model: 'sonnet', answer: bugs },
    ],
  });

const first = () => round(1, [], answer(), answer({ findings: [report()] }));
const says = (conclusion: 'still_present' | 'fixed' | 'disputed') =>
  answer({ conclusions: [{ id: 'F-1', conclusion, duplicateOf: null }] });

describe('findings register', () => {
  it('merges the same file, category and overlapping lines into one id', () => {
    const findings = round(
      1,
      [],
      answer({ findings: [report({ severity: 'should' })] }),
      answer({ findings: [report({ startLine: 12, endLine: 20 }), report({ file: 'b.ts' })] }),
    );
    expect(findings.map((f) => [f.id, f.role, f.severity])).toEqual([
      ['F-1', 'spec', 'must'],
      ['F-2', 'bugs', 'must'],
    ]);
    expect(verdictOf(findings)).toBe('fail');
  });

  it('keeps both texts and the wider lines of a merged report', () => {
    const [finding] = round(
      1,
      [],
      answer({ findings: [report({ description: 'rounding' })] }),
      answer({ findings: [report({ startLine: 11, endLine: 15, description: 'null' })] }),
    );
    expect(finding).toMatchObject({
      startLine: 10,
      endLine: 15,
      description: 'rounding\nAlso (bugs): null',
    });
  });

  it('gives the surviving finding the severity of its duplicate', () => {
    const two = round(
      1,
      [],
      answer({ findings: [report({ severity: 'consider' })] }),
      answer({ findings: [report({ file: 'b.ts' })] }),
    );
    const merged = answer({
      conclusions: [
        { id: 'F-1', conclusion: 'still_present', duplicateOf: null },
        { id: 'F-2', conclusion: 'duplicate_of', duplicateOf: 'F-1' },
      ],
    });
    expect(verdictOf(round(2, two, merged, merged))).toBe('fail');
  });

  it('carries a must along a chain of duplicates', () => {
    const three = round(
      1,
      [],
      answer({ findings: [report({ severity: 'consider' })] }),
      answer({
        findings: [report({ file: 'b.ts', severity: 'should' }), report({ file: 'c.ts' })],
      }),
    );
    const chained = answer({
      conclusions: [
        { id: 'F-1', conclusion: 'still_present', duplicateOf: null },
        { id: 'F-2', conclusion: 'duplicate_of', duplicateOf: 'F-1' },
        { id: 'F-3', conclusion: 'duplicate_of', duplicateOf: 'F-2' },
      ],
    });
    const after = round(2, three, chained, chained);
    expect(after[0]).toMatchObject({ status: 'open', severity: 'must' });
    expect(verdictOf(after)).toBe('fail');
  });

  it('keeps a finding open while any reviewer still sees it', () => {
    const [finding] = round(2, first(), says('fixed'), says('still_present'));
    expect(finding).toMatchObject({ id: 'F-1', status: 'open', firstRound: 1, lastRound: 2 });
  });

  it('marks a finding that returns after it was fixed as reopened, under the same id', () => {
    const fixed = round(2, first(), says('fixed'), says('disputed'));
    expect(fixed[0]).toMatchObject({ status: 'fixed' });
    expect(verdictOf(fixed)).toBe('pass');

    const back = round(3, fixed, answer({ findings: [report()] }), answer());
    expect(back).toHaveLength(1);
    expect(back[0]).toMatchObject({ id: 'F-1', status: 'open', reopened: true, lastRound: 3 });
  });

  it('closes as disputed only when both dispute', () => {
    expect(round(2, first(), says('disputed'), says('disputed'))[0]?.status).toBe('disputed');
  });

  it('asks for exactly one conclusion per open finding', () => {
    expect(checkConclusions(says('fixed'), ['F-1'])).toBeNull();
    expect(checkConclusions(answer(), ['F-1'])).toContain('F-1');
    expect(checkConclusions(says('fixed'), [])).toContain('F-1');
  });

  it('accepts a duplicate only of an earlier open finding', () => {
    const duplicate = (id: string, duplicateOf: string) =>
      answer({ conclusions: [{ id, conclusion: 'duplicate_of', duplicateOf }] });
    const both = answer({
      conclusions: [
        { id: 'F-1', conclusion: 'still_present', duplicateOf: null },
        { id: 'F-2', conclusion: 'duplicate_of', duplicateOf: 'F-1' },
      ],
    });
    expect(checkConclusions(both, ['F-1', 'F-2'])).toBeNull();
    expect(checkConclusions(duplicate('F-1', 'F-2'), ['F-1'])).toContain('F-2');
  });
});
