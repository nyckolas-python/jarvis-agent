import { asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { ThreadRepository } from '../../application/ports/thread-repository.js';
import type { Thread } from '../../domain/index.js';
import type { Executor } from './client.js';
import {
  messages,
  permissionRequests,
  runEvents,
  runs,
  sessions,
  taskEvents,
  tasks,
  threads,
  watches,
  reviewFindings,
  reviewRounds,
} from './schema.js';
import { toDate, toIso } from './time.js';

type Row = typeof threads.$inferSelect;

const toDomain = (row: Row): Thread => ({
  id: row.id,
  title: row.title,
  createdAt: toIso(row.createdAt),
  updatedAt: toIso(row.updatedAt),
  archivedAt: row.archivedAt === null ? null : toIso(row.archivedAt),
  provider: row.provider as Thread['provider'],
});

const toRow = (thread: Thread): Row => ({
  id: thread.id,
  title: thread.title,
  createdAt: toDate(thread.createdAt),
  updatedAt: toDate(thread.updatedAt),
  archivedAt: thread.archivedAt === null ? null : toDate(thread.archivedAt),
  provider: thread.provider,
});

export class PgThreadRepository implements ThreadRepository {
  constructor(private readonly db: Executor) {}

  async get(id: string): Promise<Thread | null> {
    const [row] = await this.db.select().from(threads).where(eq(threads.id, id));
    return row === undefined ? null : toDomain(row);
  }

  async lock(id: string): Promise<Thread | null> {
    // `no key update`: rows that only reference the thread can still be inserted.
    const [row] = await this.db
      .select()
      .from(threads)
      .where(eq(threads.id, id))
      .for('no key update');
    return row === undefined ? null : toDomain(row);
  }

  async list(): Promise<readonly Thread[]> {
    const rows = await this.db
      .select()
      .from(threads)
      .orderBy(desc(threads.updatedAt), asc(threads.id));
    return rows.map(toDomain);
  }

  async save(thread: Thread): Promise<void> {
    const values = toRow(thread);
    await this.db.insert(threads).values(values).onConflictDoUpdate({
      target: threads.id,
      set: values,
    });
  }

  /**
   * Children first, because every table points at its parent without `on delete`. The journals are
   * append-only (ADR-0010): their triggers let a delete through only when this transaction says so with
   * `jarvis.purge_journals`. `set_config(..., true)` is transaction-local: it ends with the caller's transaction, or with this one
   * when there is none.
   */
  async deleteWithContents(threadId: string): Promise<void> {
    // Its own transaction (a savepoint inside the caller's): the purge flag must cover every statement.
    await this.db.transaction(async (db) => {
      await db.execute(sql`select set_config('jarvis.purge_journals', 'on', true)`);
      const taskIds = db.select({ id: tasks.id }).from(tasks).where(eq(tasks.threadId, threadId));
      const runIds = db.select({ id: runs.id }).from(runs).where(eq(runs.threadId, threadId));
      await db.delete(runEvents).where(inArray(runEvents.runId, runIds));
      await db.delete(permissionRequests).where(eq(permissionRequests.threadId, threadId));
      await db.delete(runs).where(eq(runs.threadId, threadId));
      await db.delete(sessions).where(eq(sessions.threadId, threadId));
      await db.delete(reviewRounds).where(inArray(reviewRounds.taskId, taskIds));
      await db.delete(reviewFindings).where(inArray(reviewFindings.taskId, taskIds));
      await db.delete(watches).where(inArray(watches.taskId, taskIds));
      await db.delete(taskEvents).where(inArray(taskEvents.taskId, taskIds));
      await db.delete(messages).where(eq(messages.threadId, threadId));
      await db.delete(tasks).where(eq(tasks.threadId, threadId));
      await db.delete(threads).where(eq(threads.id, threadId));
    });
  }
}
