import type {
  FindingCategory,
  FindingSeverity,
  FindingStatus,
  ProviderName,
  ReviewRole,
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
