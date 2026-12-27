import type { FindingCategory } from '@jarvis/shared';
import type { ReviewFinding, ReviewRound } from '../../domain/review.js';

/** A category and file that reviews of this repository's other tasks have reported before. */
export interface RecurringFinding {
  readonly category: FindingCategory;
  readonly file: string;
  /** How many other tasks reported it. */
  readonly tasks: number;
}

/** ADR-0037: the findings register. */
export interface ReviewRepository {
  addRound(round: ReviewRound): Promise<void>;
  /** Oldest first. */
  listRounds(taskId: string): Promise<readonly ReviewRound[]>;
  /** By finding number. */
  listFindings(taskId: string): Promise<readonly ReviewFinding[]>;
  /** Inserts new findings and overwrites the ones whose id the task already has. */
  saveFindings(findings: readonly ReviewFinding[]): Promise<void>;
  /**
   * Among the other tasks of the same repository (same `repo` and host as `taskId`'s), most
   * frequent first, at most `limit`.
   */
  recurring(taskId: string, limit: number): Promise<readonly RecurringFinding[]>;
}
