import type { AttachmentDto, ProviderName } from '@jarvis/shared';
import {
  createThread,
  executorsOf,
  routeOwnerMessage,
  type OwnerMessageRoute,
  type Provider,
} from '../../domain/index.js';
import { ForbiddenError, InvalidInputError, NotFoundError } from '../errors.js';
import { FILES_ONLY_ANSWER, FILES_ONLY_TITLE } from './files-only.js';
import type { AttachmentStore } from '../ports/attachment-store.js';
import type { ConfigProvider } from '../ports/config-provider.js';
import type { IdGenerator } from '../ports/id-generator.js';
import type { Repositories } from '../ports/unit-of-work.js';
import type { AnswerDecision } from '../tasks/answer-decision.js';
import type { AnswerQuestion } from '../tasks/answer-question.js';
import type { TaskDeps } from '../tasks/deps.js';
import { findOpenCard } from '../tasks/guards.js';
import { transact, type Outbox } from '../transaction.js';

export interface PostedOwnerMessage {
  readonly threadId: string;
  readonly messageId: string;
  readonly route: OwnerMessageRoute;
}

const TITLE_LENGTH = 60;

function titleOf(text: string): string {
  const line = text.trim().split('\n')[0] || FILES_ONLY_TITLE;
  return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH - 1)}…` : line;
}

/**
 * SLK-01, SLK-02, DSP-04: an owner message opens a thread or continues one, and is routed.
 * No active task in the thread -> the dispatcher; an active task -> its worker, and a text reply
 * while the task waits on a question card answers that card.
 */
export class PostOwnerMessage {
  constructor(
    private readonly deps: TaskDeps & {
      readonly ids: IdGenerator;
      readonly answerQuestion: AnswerQuestion;
      readonly answerDecision: AnswerDecision;
      readonly attachments: AttachmentStore;
      readonly config: ConfigProvider;
      readonly providerRegistry: readonly Provider[];
    },
  ) {}

  /** `threadId` absent: the message starts a new thread. `attachmentIds` are uploads to claim (ADR-0032). */
  async execute(input: {
    readonly threadId?: string;
    readonly text: string;
    readonly attachmentIds?: readonly string[];
    /** The executor for the thread's next task; absent keeps the earlier choice. */
    readonly provider?: ProviderName;
  }): Promise<PostedOwnerMessage> {
    const attachmentIds = input.attachmentIds ?? [];
    const { maxPerMessage } = this.deps.config.current().attachments;
    if (input.text === '' && attachmentIds.length === 0) {
      throw new InvalidInputError('A message needs text or at least one attachment');
    }
    if (attachmentIds.length > maxPerMessage) {
      throw new InvalidInputError(`At most ${maxPerMessage} files per message`);
    }
    if (new Set(attachmentIds).size !== attachmentIds.length) {
      throw new InvalidInputError('The same attachment is named twice');
    }
    const { provider } = input;
    if (
      provider !== undefined &&
      !executorsOf(this.deps.providerRegistry).some((executor) => executor.name === provider)
    ) {
      throw new InvalidInputError(`Provider "${provider}" cannot execute tasks`);
    }

    let claimedIn: string | null = null;
    let posted: PostedOwnerMessage;
    try {
      posted = await transact(this.deps, async (tx, outbox) => {
        const threadId = input.threadId ?? (await this.openThread(tx, outbox, input.text));
        if (provider !== undefined) await this.choose(tx, outbox, threadId, provider);
        // Copy before the commit: a refused id or a rollback leaves the uploads usable (ATT-10).
        let attachments: readonly AttachmentDto[] = [];
        if (attachmentIds.length > 0) {
          claimedIn = threadId;
          attachments = await this.deps.attachments.claim(attachmentIds, threadId);
        }
        return this.post(tx, outbox, threadId, input.text, attachments);
      });
    } catch (error) {
      if (claimedIn !== null)
        await this.quietly(() => this.deps.attachments.unclaim(claimedIn!, attachmentIds));
      throw error;
    }
    if (attachmentIds.length > 0) {
      await this.quietly(() => this.deps.attachments.releasePending(attachmentIds));
    }
    return posted;
  }

  private async choose(
    tx: Repositories,
    outbox: Outbox,
    threadId: string,
    provider: ProviderName,
  ): Promise<void> {
    // Locked first: a task being created right now is visible once the lock is ours.
    const thread = await tx.threads.lock(threadId);
    if (thread === null) throw new NotFoundError('thread', threadId);
    if ((await tx.tasks.activeForThread(threadId)) !== null) {
      throw new ForbiddenError(`thread ${threadId} has an active task; its executor is fixed`);
    }
    await tx.threads.save({ ...thread, provider });
    outbox.threadChanged(threadId);
  }

  private async quietly(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (error) {
      this.deps.notifiers.logger.warn('attachment cleanup failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async post(
    tx: Repositories,
    outbox: Outbox,
    threadId: string,
    text: string,
    attachments: readonly AttachmentDto[],
  ): Promise<PostedOwnerMessage> {
    const task = await tx.tasks.activeForThread(threadId);
    const route = routeOwnerMessage({
      task,
      dispatcherBusy: task === null && (await tx.runs.dispatcherBusy(threadId)),
    });
    const message = await this.deps.messages.postOwner(tx, outbox, {
      threadId,
      taskId: task?.id ?? null,
      text,
      attachments: [...attachments],
    });

    if (task !== null) {
      const cards = await tx.messages.openCards(task.id);
      const question = findOpenCard(cards, 'question');
      const decision = task.stage === 'Spec Review' ? findOpenCard(cards, 'decision') : null;
      if (question !== null) {
        await this.deps.answerQuestion.answerWithin(tx, outbox, question, task, message);
      } else if (decision !== null) {
        // WRK-04: a comment instead of an approval sends the worker back to the spec.
        const answer = {
          decision: 'request_changes',
          comment: text === '' ? FILES_ONLY_ANSWER : text,
        } as const;
        await this.deps.answerDecision.answerWithin(tx, outbox, decision, task, answer, message);
      } else {
        await this.deps.writer.note(tx, task.id, 'owner_input', 'owner', {
          messageId: message.id,
        });
        outbox.deliverToWorker(task.id);
      }
    } else if (route === 'dispatcher') {
      outbox.requestDispatcherTurn(threadId);
    }
    return { threadId, messageId: message.id, route };
  }

  private async openThread(tx: Repositories, outbox: Outbox, text: string): Promise<string> {
    const thread = createThread({
      id: this.deps.ids.threadId(),
      title: titleOf(text),
      at: this.deps.clock.now(),
    });
    await tx.threads.save(thread);
    outbox.threadChanged(thread.id);
    return thread.id;
  }
}
