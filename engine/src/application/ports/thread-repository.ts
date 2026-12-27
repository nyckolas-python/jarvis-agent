import type { Thread } from '../../domain/index.js';

export interface ThreadRepository {
  get(id: string): Promise<Thread | null>;
  /**
   * `get` that holds the thread until the transaction ends. Whoever reads the thread's task or
   * executor in order to write takes it first, so the two cannot interleave.
   */
  lock(id: string): Promise<Thread | null>;
  /** Insert or update. */
  save(thread: Thread): Promise<void>;
  /** Every thread, most recently active first. */
  list(): Promise<readonly Thread[]>;
  /**
   * Remove the thread and everything that references it: its tasks with their run events, permission
   * requests, runs, sessions, watches, journal rows and messages, then the thread's own rows. Only for
   * a thread with no running run and no active task (`DeleteThread` checks).
   */
  deleteWithContents(threadId: string): Promise<void>;
}
