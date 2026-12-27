import type {
  FindingCategory,
  FindingSeverity,
  FindingStatus,
  ProviderName,
  ReviewRole,
  ReviewerAnswer,
  TokenUsage,
} from '@jarvis/shared';
import type { IsoTime } from './time.js';

/** `incomplete`: a reviewer gave no valid answer. It never counts as a round. */
export type ReviewRoundStatus = 'closed' | 'incomplete';
export type ReviewVerdict = 'pass' | 'fail';

export interface ReviewerUse {
  readonly role: ReviewRole;
  readonly provider: ProviderName;
  readonly model: string;
  /** `ok` or the kind of failure. */
  readonly outcome: string;
}

export interface ReviewRound {
  /** `<taskId>:<attempt>`; attempts count incomplete ones too. */
  readonly id: string;
  readonly taskId: string;
  /** 1-based among closed rounds; an incomplete attempt carries the number it tried to close. */
  readonly number: number;
  readonly headSha: string;
  readonly status: ReviewRoundStatus;
  /** Null unless closed. */
  readonly verdict: ReviewVerdict | null;
  readonly reviewers: readonly ReviewerUse[];
  /** What the reviewers reported, together. */
  readonly tokens: TokenUsage;
  readonly startedAt: IsoTime;
}

export interface ReviewFinding {
  /** `F-<n>`, unique within the task and never reused. */
  readonly id: string;
  readonly taskId: string;
  /** Who reported it first. */
  readonly role: ReviewRole;
  readonly provider: ProviderName;
  readonly model: string;
  readonly severity: FindingSeverity;
  readonly category: FindingCategory;
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly description: string;
  readonly status: FindingStatus;
  readonly firstRound: number;
  readonly lastRound: number;
  /** It came back after it was accepted as fixed. */
  readonly reopened: boolean;
  readonly duplicateOf: string | null;
}

export const findingId = (seq: number): string => `F-${seq}`;
export const findingSeq = (id: string): number => Number(id.slice(2));

export interface RoleAnswer {
  readonly role: ReviewRole;
  readonly provider: ProviderName;
  readonly model: string;
  readonly answer: ReviewerAnswer;
}

/**
 * Why the conclusions of an answer are unusable, or null. A reviewer owes exactly one per open
 * finding; a duplicate names an open finding with a lower number, so no two can close each other.
 */
export function checkConclusions(
  answer: ReviewerAnswer,
  openIds: readonly string[],
): string | null {
  const missing = new Set(openIds);
  for (const { id, conclusion, duplicateOf } of answer.conclusions) {
    if (!missing.delete(id)) return `${id} is not an open finding, or has two conclusions`;
    if (conclusion !== 'duplicate_of') continue;
    if (
      duplicateOf === null ||
      !openIds.includes(duplicateOf) ||
      findingSeq(duplicateOf) >= findingSeq(id)
    ) {
      return `${id}: duplicateOf must name an earlier open finding, got ${duplicateOf}`;
    }
  }
  return missing.size === 0 ? null : `no conclusion for ${[...missing].join(', ')}`;
}

const SEVERITY_RANK: Readonly<Record<FindingSeverity, number>> = {
  consider: 0,
  should: 1,
  must: 2,
};

const worst = (a: FindingSeverity, b: FindingSeverity): FindingSeverity =>
  SEVERITY_RANK[b] > SEVERITY_RANK[a] ? b : a;

/** What the conclusions of one round make of a finding that was open before it. */
function concluded(
  finding: ReviewFinding,
  answers: readonly RoleAnswer[],
  number: number,
): ReviewFinding {
  const said = answers.flatMap(({ answer }) =>
    answer.conclusions.filter((c) => c.id === finding.id),
  );
  if (said.length === 0 || said.some((c) => c.conclusion === 'still_present')) {
    return { ...finding, lastRound: number };
  }
  const duplicate = said.find((c) => c.conclusion === 'duplicate_of');
  if (duplicate !== undefined) {
    return { ...finding, status: 'duplicate', duplicateOf: duplicate.duplicateOf };
  }
  const status = said.some((c) => c.conclusion === 'fixed') ? 'fixed' : 'disputed';
  return { ...finding, status };
}

const samePlace = (a: ReviewFinding, b: ReviewerAnswer['findings'][number]): boolean =>
  a.file === b.file &&
  a.category === b.category &&
  a.startLine <= b.endLine &&
  b.startLine <= a.endLine;

/**
 * The register after a closed round: every finding of the task, by number. A report at the place of
 * a known finding (same file and category, overlapping lines) keeps its id. There is no fuzzy
 * matching on the text.
 */
export function applyRound(input: {
  readonly taskId: string;
  readonly number: number;
  readonly existing: readonly ReviewFinding[];
  readonly answers: readonly RoleAnswer[];
}): ReviewFinding[] {
  const { taskId, number, existing, answers } = input;
  const before = new Map(existing.map((f) => [f.id, f]));
  const findings = existing.map((f) => (f.status === 'open' ? concluded(f, answers, number) : f));
  // The surviving finding takes the severity of what was folded into it, so no `must` is lost.
  // A duplicate points to a lower number, so going from the highest down carries it along a chain.
  for (let i = findings.length - 1; i >= 0; i -= 1) {
    const f = findings[i] as ReviewFinding;
    if (f.status !== 'duplicate' || before.get(f.id)?.status !== 'open') continue;
    const at = findings.findIndex((target) => target.id === f.duplicateOf);
    const target = findings[at];
    if (at !== i && target !== undefined) {
      findings[at] = { ...target, severity: worst(target.severity, f.severity) };
    }
  }
  let seq = Math.max(0, ...existing.map((f) => findingSeq(f.id)));

  for (const { role, provider, model, answer } of answers) {
    for (const reported of answer.findings) {
      let at = findings.findIndex((f) => samePlace(f, reported));
      // A duplicate stands for the finding it duplicates.
      const duplicateOf = findings[at]?.duplicateOf;
      if (duplicateOf) at = findings.findIndex((f) => f.id === duplicateOf);
      const known = findings[at];
      if (known === undefined) {
        seq += 1;
        findings.push({
          ...reported,
          id: findingId(seq),
          taskId,
          role,
          provider,
          model,
          status: 'open',
          firstRound: number,
          lastRound: number,
          reopened: false,
          duplicateOf: null,
        });
        continue;
      }
      findings[at] = {
        ...known,
        severity: worst(known.severity, reported.severity),
        startLine: Math.min(known.startLine, reported.startLine),
        endLine: Math.max(known.endLine, reported.endLine),
        // Two reports at one place may be two problems: neither text is dropped.
        description: known.description.includes(reported.description)
          ? known.description
          : `${known.description}\nAlso (${role}): ${reported.description}`,
        status: 'open',
        lastRound: number,
        reopened: known.reopened || before.get(known.id)?.status === 'fixed',
        duplicateOf: null,
      };
    }
  }
  return findings;
}

export const openMusts = (findings: readonly ReviewFinding[]): ReviewFinding[] =>
  findings.filter((f) => f.status === 'open' && f.severity === 'must');

export const verdictOf = (findings: readonly ReviewFinding[]): ReviewVerdict =>
  openMusts(findings).length === 0 ? 'pass' : 'fail';
