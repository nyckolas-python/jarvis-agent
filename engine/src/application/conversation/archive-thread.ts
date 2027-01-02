import { archiveThread, unarchiveThread } from '../../domain/index.js';
import { NotFoundError } from '../errors.js';
import type { SweepAttachments } from '../attachments/attachment-use-cases.js';
import type { Clock } from '../ports/clock.js';
import { transact, type TransactionDeps } from '../transaction.js';

/**
 * The owner archives a thread or brings it back. Archiving only hides the thread from the list:
 * its task, runs and cards go on as they are, so any thread can be archived at any time.
 */
export class ArchiveThread {
  constructor(
    private readonly deps: TransactionDeps & {
      readonly clock: Clock;
      readonly sweepAttachments: SweepAttachments;
    },
  ) {}

  async execute(input: { readonly threadId: string; readonly archived: boolean }): Promise<void> {
    await transact(this.deps, async (tx, outbox) => {
      // Locked: the whole row is saved below, so an unlocked read could undo an executor choice.
      const thread = await tx.threads.lock(input.threadId);
      if (thread === null) throw new NotFoundError('thread', input.threadId);
      const changed = input.archived
        ? archiveThread(thread, this.deps.clock.now())
        : unarchiveThread(thread);
      if (changed === thread) return;
      await tx.threads.save(changed);
      outbox.threadChanged(thread.id);
    });
    // ATT-23: an archived thread with nothing going on loses its files now; the sweep covers the rest.
    if (input.archived) {
      try {
        await this.deps.sweepAttachments.execute();
      } catch (error) {
        this.deps.notifiers.logger.warn('attachment sweep after archive failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}
