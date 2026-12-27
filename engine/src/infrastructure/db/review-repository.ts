import { asc, eq, sql } from 'drizzle-orm';
import type {
  RecurringFinding,
  ReviewRepository,
} from '../../application/ports/review-repository.js';
import { findingId, findingSeq, type ReviewFinding, type ReviewRound } from '../../domain/index.js';
import type { Executor } from './client.js';
import { reviewFindings, reviewRounds } from './schema.js';
import { toDate, toIso } from './time.js';

type RoundRow = typeof reviewRounds.$inferSelect;
type FindingRow = typeof reviewFindings.$inferSelect;

const toRound = (row: RoundRow): ReviewRound => ({
  id: row.id,
  taskId: row.taskId,
  number: row.number,
  headSha: row.headSha,
  status: row.status as ReviewRound['status'],
  verdict: row.verdict as ReviewRound['verdict'],
  reviewers: row.reviewers,
  tokens: {
    input: row.tokensInput,
    output: row.tokensOutput,
    cacheRead: row.tokensCacheRead,
    cacheWrite: row.tokensCacheWrite,
  },
  startedAt: toIso(row.startedAt),
});

const toFinding = ({ seq, ...row }: FindingRow): ReviewFinding => ({
  ...(row as Omit<ReviewFinding, 'id'>),
  id: findingId(seq),
});

export class PgReviewRepository implements ReviewRepository {
  constructor(private readonly db: Executor) {}

  async addRound({ tokens, startedAt, reviewers, ...round }: ReviewRound): Promise<void> {
    await this.db.insert(reviewRounds).values({
      ...round,
      reviewers: [...reviewers],
      tokensInput: tokens.input,
      tokensOutput: tokens.output,
      tokensCacheRead: tokens.cacheRead,
      tokensCacheWrite: tokens.cacheWrite,
      startedAt: toDate(startedAt),
    });
  }

  async listRounds(taskId: string): Promise<readonly ReviewRound[]> {
    const rows = await this.db
      .select()
      .from(reviewRounds)
      .where(eq(reviewRounds.taskId, taskId))
      .orderBy(asc(reviewRounds.ord));
    return rows.map(toRound);
  }

  async listFindings(taskId: string): Promise<readonly ReviewFinding[]> {
    const rows = await this.db
      .select()
      .from(reviewFindings)
      .where(eq(reviewFindings.taskId, taskId))
      .orderBy(asc(reviewFindings.seq));
    return rows.map(toFinding);
  }

  async saveFindings(findings: readonly ReviewFinding[]): Promise<void> {
    for (const { id, ...finding } of findings) {
      const row = { ...finding, seq: findingSeq(id) };
      await this.db
        .insert(reviewFindings)
        .values(row)
        .onConflictDoUpdate({ target: [reviewFindings.taskId, reviewFindings.seq], set: row });
    }
  }

  async recurring(taskId: string, limit: number): Promise<readonly RecurringFinding[]> {
    const result = await this.db.execute(sql`
      select f.category, f.file, count(distinct f.task_id)::int as tasks
      from review_findings f
      join tasks t on t.id = f.task_id
      join tasks own on own.id = ${taskId}
      where f.task_id <> own.id
        and t.target_repo_host is not distinct from own.target_repo_host
        and t.target_repo_owner is not distinct from own.target_repo_owner
        and t.target_repo_name is not distinct from own.target_repo_name
      group by f.category, f.file
      order by tasks desc, f.category, f.file
      limit ${limit}
    `);
    return result.rows as unknown as RecurringFinding[];
  }
}
