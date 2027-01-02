import { DEFAULT_PROVIDER, isActive, repoSlug, type TargetRepo } from '../../domain/index.js';
import type { ThreadDto } from '@jarvis/shared';
import type { Task, Thread } from '../../domain/index.js';
import { threadNeedsOwner } from './waiting.js';

/** A row of the thread list: the thread plus the task it shows, if any. */
export function toThreadDto(
  thread: Thread,
  task: Task | null,
  hasOpenCard: boolean,
  working: ReadonlySet<string>,
  defaultRepo: { readonly owner: string; readonly name: string } | null,
): ThreadDto {
  return {
    id: thread.id,
    title: thread.title,
    taskId: task?.id ?? null,
    stage: task?.stage ?? null,
    kind: task?.kind ?? null,
    working: task !== null && working.has(task.id),
    held: task?.held ?? false,
    model: task?.model ?? null,
    ...(task === null ? {} : { taskProvider: task.provider }),
    provider:
      task !== null && isActive(task) ? task.provider : (thread.provider ?? DEFAULT_PROVIDER),
    prNumber: task?.pr?.number ?? null,
    prUrl: task?.pr?.url ?? null,
    repo: repoOf(task, defaultRepo),
    branch: task?.branch ?? null,
    waitingForOwner: threadNeedsOwner(task, hasOpenCard),
    archived: thread.archivedAt !== null,
    lastActivityAt: thread.updatedAt,
  };
}

function repoOf(task: Task | null, defaultRepo: TargetRepo | null): string | null {
  if (task === null) return null;
  const repo = task.targetRepo ?? defaultRepo;
  return repo === null ? null : repoSlug(repo);
}
