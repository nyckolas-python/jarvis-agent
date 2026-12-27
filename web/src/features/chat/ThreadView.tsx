import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { ProviderName, AttachmentDto, ThreadDetailDto } from '@jarvis/shared';
import {
  useCanMutate,
  useOverview,
  usePostMessage,
  useSession,
  useThread,
} from '../../api/queries';
import { ErrorBlock } from '../../components/ErrorBlock';
import { Loading } from '../../components/Loading';
import { ActiveRunRow } from './ActiveRunRow';
import { Composer } from './Composer';
import { DropZone } from './DropZone';
import { groupRuns } from './messages/groupRuns';
import { useExplainReplies } from './messages/ExplainFrame';
import { groupSystem } from './messages/groupSystem';
import { MessageItem, OwnerBubble } from './messages/MessageItem';
import { SystemLines } from './messages/SystemLines';
import { WorkedFold } from './messages/WorkedFold';
import { ExecutorSelect, ModelSelect } from './TaskControls';
import { TaskPanel } from './TaskPanel';
import { ThreadHeader } from './ThreadHeader';
import { isTerminalStage } from './threadFilters';
import { useAttachments } from './useAttachments';
import styles from './ThreadView.module.css';

/**
 * GR-27: the action cards (decision, question, permission) that wait for the owner and are not in view.
 * Returns the first of them, or null; without IntersectionObserver nothing is reported.
 */
function useOffscreenActionCard(feed: RefObject<HTMLDivElement | null>, watch: unknown) {
  const [target, setTarget] = useState<{ card: HTMLElement; below: boolean } | null>(null);
  useEffect(() => {
    const root = feed.current;
    if (!root || typeof IntersectionObserver === 'undefined') return undefined;
    const cards = Array.from(root.querySelectorAll<HTMLElement>('[data-action-card]'));
    const visible = new Map<HTMLElement, boolean>(cards.map((card) => [card, true]));
    const below = new Map<HTMLElement, boolean>();
    const update = () => {
      const hidden = cards.filter(
        (card) => visible.get(card) === false && card.closest('[hidden]') === null,
      );
      const first = hidden[0];
      setTarget(first ? { card: first, below: below.get(first) ?? false } : null);
    };
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const card = entry.target as HTMLElement;
          visible.set(card, entry.isIntersecting);
          below.set(card, entry.boundingClientRect.top > (entry.rootBounds?.top ?? 0));
        }
        update();
      },
      { root },
    );
    for (const card of cards) observer.observe(card);
    update();
    return () => observer.disconnect();
  }, [feed, watch]);
  return target;
}

interface FailedSend {
  id: number;
  text: string;
  /** Files the failed message carried: they stay uploaded, so a retry sends the same ids (ATT-04). */
  files: AttachmentDto[];
}

const STATUS_QUESTION = "What's the current status?";

export function ThreadView({ threadId }: { threadId: string }) {
  const thread = useThread(threadId);
  if (thread.isPending) return <Loading label="Loading thread…" />;
  if (thread.isError) {
    return (
      <ErrorBlock
        error={thread.error}
        title="Could not load this thread"
        onRetry={() => void thread.refetch()}
      />
    );
  }
  return <LoadedThread key={threadId} thread={thread.data} />;
}

function LoadedThread({ thread }: { thread: ThreadDetailDto }) {
  const canMutate = useCanMutate();
  const overview = useOverview();
  const post = usePostMessage(thread.id);
  const dispatcher = useSession(thread.dispatcherSessionId ?? undefined);
  const [draft, setDraft] = useState('');
  // ADR-0033: a reply made on the spec page lands in the composer; the owner sends it.
  useExplainReplies(
    useCallback(
      (text: string) =>
        setDraft((current) => (current.trim() === '' ? text : `${current}\n\n${text}`)),
      [],
    ),
  );
  const [failed, setFailed] = useState<FailedSend[]>([]);
  const nextId = useRef(0);
  const feed = useRef<HTMLDivElement>(null);

  const attachments = useAttachments();

  // The owner's choice for the next task; an active task keeps its own executor.
  const [provider, setProvider] = useState<ProviderName | null>(null);
  const executorLocked = thread.taskId !== null && !isTerminalStage(thread.stage);

  const send = (text: string, attachmentIds: string[] = []) => {
    const files = attachments.items.flatMap((item) =>
      item.attachment !== null && attachmentIds.includes(item.attachment.id)
        ? [item.attachment]
        : [],
    );
    const body = {
      text,
      ...(attachmentIds.length === 0 ? {} : { attachmentIds }),
      ...(provider === null || executorLocked ? {} : { provider }),
    };
    post.mutate(body, {
      // The engine has stored the choice; sending it again could be refused once the task exists.
      onSuccess: () => setProvider((current) => (current === body.provider ? null : current)),
      onError: () => {
        nextId.current += 1;
        setFailed((list) => [...list, { id: nextId.current, text, files }]);
      },
    });
  };

  const retryFailed = (entry: FailedSend) => {
    setFailed((list) => list.filter((item) => item.id !== entry.id));
    send(
      entry.text,
      entry.files.map((file) => file.id),
    );
  };

  // In a task thread free text goes to the worker, so Status only brings the status card into view;
  // without a task the question goes to the dispatcher (DSP-05).
  const showStatus = () => {
    if (thread.taskId === null) {
      send(STATUS_QUESTION);
      return;
    }
    const card = feed.current?.querySelector<HTMLElement>(`[data-status-card="${thread.taskId}"]`);
    card?.scrollIntoView?.({ block: 'center' });
    card?.focus();
  };

  const lastMessage = thread.messages.at(-1)?.id;
  useEffect(() => {
    const element = feed.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [lastMessage, failed.length, thread.dispatcherBusy, thread.activeRun?.runId]);

  const offscreen = useOffscreenActionCard(feed, thread.messages);
  const offscreenCard = offscreen?.card ?? null;
  const cardBelow = offscreen?.below ?? false;
  const jumpToCard = () => {
    if (!offscreenCard) return;
    offscreenCard.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    offscreenCard
      .querySelector<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), textarea:not(:disabled)',
      )
      ?.focus({ preventScroll: true });
  };

  const cancelled = thread.stage === 'Cancelled';
  const paused = overview.data?.usage.paused ?? false;
  const feedItems = groupSystem(groupRuns(thread.messages, dispatcher.data?.runs ?? []));
  const renderMessage = (message: ThreadDetailDto['messages'][number]) => (
    <MessageItem
      key={message.id}
      message={message}
      cancelled={cancelled}
      onRetry={send}
      stage={thread.stage}
      activeRun={thread.activeRun}
    />
  );
  // DSP-10: a message to a task whose worker is not running waits for it.
  const queueHint =
    thread.taskId !== null && !thread.working && !isTerminalStage(thread.stage)
      ? "The task's worker is not running, so a message waits for it. Send now hands it to Jarvis instead."
      : null;

  return (
    <DropZone
      region={thread.title}
      className={styles.view}
      onFiles={attachments.addFiles}
      disabled={!canMutate}
    >
      <ThreadHeader thread={thread} onStatus={showStatus} />
      <TaskPanel thread={thread} />
      <div className={styles.feed} ref={feed} role="log" aria-label="Messages">
        <div className={styles.column}>
          {feedItems.map((item) => {
            if (item.type === 'message') return renderMessage(item.message);
            if (item.type === 'system') {
              return (
                <SystemLines key={`system-${item.messages[0]?.id}`} messages={item.messages} />
              );
            }
            return (
              <WorkedFold
                key={`run-${item.runId}-${item.messages[0]?.id}`}
                durationMs={item.durationMs}
              >
                {groupSystem(
                  item.messages.map((message) => ({ type: 'message' as const, message })),
                ).map((inner) =>
                  inner.type === 'message' ? (
                    renderMessage(inner.message)
                  ) : inner.type === 'system' ? (
                    <SystemLines
                      key={`system-${inner.messages[0]?.id}`}
                      messages={inner.messages}
                    />
                  ) : null,
                )}
              </WorkedFold>
            );
          })}
          {failed.map((entry) => (
            <OwnerBubble
              key={`failed-${entry.id}`}
              message={failedMessage(thread.id, entry)}
              onRetry={() => retryFailed(entry)}
            />
          ))}
          {thread.activeRun ? <ActiveRunRow run={thread.activeRun} /> : null}
        </div>
      </div>
      {offscreenCard ? (
        <div className={styles.pillSlot}>
          <button type="button" className={styles.pill} onClick={jumpToCard}>
            <span aria-hidden="true">{cardBelow ? '↓' : '↑'} </span>Waiting for your answer
          </button>
        </div>
      ) : null}
      <Composer
        value={draft}
        onValueChange={setDraft}
        onSend={send}
        attachments={attachments}
        offline={!canMutate}
        paused={paused}
        thinking={thread.dispatcherBusy && thread.activeRun === null}
        tools={
          <>
            <ModelSelect thread={thread} />
            <ExecutorSelect
              value={executorLocked ? thread.provider : (provider ?? thread.provider)}
              locked={executorLocked}
              onChange={setProvider}
            />
          </>
        }
        queueHint={queueHint}
      />
    </DropZone>
  );
}

/** A send that never reached the engine, shown as a failed owner message. */
function failedMessage(threadId: string, entry: FailedSend) {
  return {
    id: `local-${entry.id}`,
    threadId,
    taskId: null,
    createdAt: new Date().toISOString(),
    answer: null,
    answeredAt: null,
    kind: 'owner' as const,
    body: {
      text: entry.text,
      attachments: entry.files,
      delivery: 'failed' as const,
      source: 'owner' as const,
    },
  };
}
