import { DEFAULT_PROVIDER } from './provider.js';
import type { JarvisConfig, TaskKind, TaskModel, ProviderName, TaskStage } from '@jarvis/shared';
import { DomainError } from './errors.js';
import { taskEvent, type EventActor, type TaskEvent } from './task-event.js';
import type { IsoTime } from './time.js';

export interface PullRequestRef {
  readonly number: number;
  readonly url: string;
}

export interface TaskCounters {
  readonly checkRetries: number;
  readonly ciFixRounds: number;
  readonly reviewRounds: number;
}

/** A repo besides the configured default, named `owner/name` (ADR-0012). */
export interface TargetRepo {
  readonly owner: string;
  readonly name: string;
  /** ADR-0036: absent means GitHub. */
  readonly host?: RepoHost;
}

export type RepoHost = 'bitbucket';

/** How `repos.allow` and the owner name a repository: `owner/name`, or `bitbucket:workspace/repo`. */
export function repoSlug(repo: TargetRepo): string {
  return `${repo.host === undefined ? '' : `${repo.host}:`}${repo.owner}/${repo.name}`;
}

export interface Task {
  readonly id: string;
  readonly threadId: string;
  readonly title: string;
  /** ADR-0018: what the task is for; it decides which transitions are legal. */
  readonly kind: TaskKind;
  readonly stage: TaskStage;
  /** Set only while `Blocked`: the stage the task returns to when the owner answers. */
  readonly resumeStage: TaskStage | null;
  readonly branch: string;
  readonly pr: PullRequestRef | null;
  readonly counters: TaskCounters;
  readonly workerSessionId: string | null;
  readonly startedAt: IsoTime;
  readonly updatedAt: IsoTime;
  /** Why the task is `Blocked`, `Failed` or `Cancelled`; null otherwise. */
  readonly reason: string | null;
  /** The repo this task's worktree is created in, besides the configured default; null means the default. */
  readonly targetRepo: TargetRepo | null;
  /** The owner asked to wait: no worker run starts until the task is resumed. The stage is kept. */
  readonly held: boolean;
  /** The model the worker runs on, as the owner chose it; null means the configured `models.worker`. */
  readonly model: TaskModel | null;
  /** The executor of the task; fixed at creation. */
  readonly provider: ProviderName;
}

export const TERMINAL: readonly TaskStage[] = ['Done', 'Failed', 'Cancelled'];

export function isTerminal(stage: TaskStage): boolean {
  return TERMINAL.includes(stage);
}

export function isActive(task: Pick<Task, 'stage'>): boolean {
  return !isTerminal(task.stage);
}

/**
 * Whether the owner's words still reach the task's worker. A finished task takes none, except a
 * `Done` research task: its report can be questioned or extended in the same session
 * (docs/specs/research-tasks.md 4.5) without the stage changing.
 */
export function acceptsFollowUp(task: Pick<Task, 'stage' | 'kind'>): boolean {
  return !isTerminal(task.stage) || (task.kind === 'research' && task.stage === 'Done');
}

const EXITS = ['Blocked', 'Failed', 'Cancelled'] as const satisfies readonly TaskStage[];

/**
 * Legal moves of a `build` task (plan "Task stages"). `Blocked` is special: it may only return to the stage stored in
 * `resumeStage` (or be cancelled), see `canTransition`. `Failed` stores the stage it failed in and returns there only on `owner_retry`. `Done` and `Cancelled` accept nothing.
 */
export const TRANSITIONS: Readonly<Record<TaskStage, readonly TaskStage[]>> = {
  Intake: ['Context', ...EXITS],
  Context: ['Spec Review', ...EXITS],
  'Spec Review': ['Context', 'Implementing', ...EXITS],
  Implementing: ['Verifying', 'Reviewing', ...EXITS],
  Verifying: ['Implementing', 'Reviewing', 'PR Open', ...EXITS],
  Reviewing: ['Implementing', 'Verifying', 'PR Open', ...EXITS],
  'PR Open': ['Fixing', 'Done', ...EXITS],
  Fixing: ['PR Open', ...EXITS],
  Blocked: ['Cancelled'],
  Done: [],
  Failed: [],
  Cancelled: [],
};

/**
 * ADR-0018: a `ui_check` task looks at a pull request that already exists. It never writes code, so
 * it has no `Spec Review` (nothing to approve) and no `Implementing`; it never opens a PR, so it has
 * no `PR Open` and no `Fixing`. `Reviewing` is where the UI check runs, exactly as for a `build`
 * task, which is why `start_dev_server`'s guard does not move.
 */
export const UI_CHECK_TRANSITIONS: Readonly<Record<TaskStage, readonly TaskStage[]>> = {
  Intake: ['Context', ...EXITS],
  Context: ['Reviewing', ...EXITS],
  'Spec Review': [...EXITS],
  Implementing: [...EXITS],
  Verifying: [...EXITS],
  Reviewing: ['Done', ...EXITS],
  'PR Open': [...EXITS],
  Fixing: [...EXITS],
  Blocked: ['Cancelled'],
  Done: [],
  Failed: [],
  Cancelled: [],
};

/**
 * docs/specs/research-tasks.md: a `research` task investigates read-only and ends with a report.
 * `Context` is the investigation and it closes itself with `Done`: it has no spec to approve, no
 * code, no PR, so every stage between is a dead one that allows only the exits.
 */
export const RESEARCH_TRANSITIONS: Readonly<Record<TaskStage, readonly TaskStage[]>> = {
  Intake: ['Context', ...EXITS],
  Context: ['Done', ...EXITS],
  'Spec Review': [...EXITS],
  Implementing: [...EXITS],
  Verifying: [...EXITS],
  Reviewing: [...EXITS],
  'PR Open': [...EXITS],
  Fixing: [...EXITS],
  Blocked: ['Cancelled'],
  Done: [],
  Failed: [],
  Cancelled: [],
};

export function transitionsOf(kind: TaskKind): Readonly<Record<TaskStage, readonly TaskStage[]>> {
  if (kind === 'ui_check') return UI_CHECK_TRANSITIONS;
  if (kind === 'research') return RESEARCH_TRANSITIONS;
  return TRANSITIONS;
}

export type TransitionCause =
  | 'worker_started'
  | 'spec_submitted'
  | 'spec_changes_requested'
  | 'spec_approved'
  | 'stage_reported'
  | 'pr_reported'
  | 'checks_started'
  | 'checks_red'
  | 'pr_opened'
  | 'ci_failed'
  | 'ci_recovered'
  | 'review_comment'
  | 'owner_request'
  | 'ci_green_approved'
  | 'pr_merged'
  | 'pr_closed'
  | 'owner_done'
  | 'ask_owner'
  | 'source_unavailable'
  | 'rounds_exhausted'
  | 'owner_answered'
  | 'owner_retry'
  | 'checks_exhausted'
  | 'task_timeout'
  | 'start_failed'
  | 'owner_cancelled';

/** Who triggers each cause; recorded as the journal actor. */
export const CAUSE_ACTOR: Readonly<Record<TransitionCause, EventActor>> = {
  worker_started: 'system',
  spec_submitted: 'agent',
  spec_changes_requested: 'owner',
  spec_approved: 'owner',
  stage_reported: 'agent',
  pr_reported: 'agent',
  checks_started: 'system',
  checks_red: 'system',
  pr_opened: 'system',
  ci_failed: 'system',
  ci_recovered: 'system',
  review_comment: 'system',
  owner_request: 'owner',
  ci_green_approved: 'system',
  pr_merged: 'system',
  pr_closed: 'system',
  owner_done: 'owner',
  ask_owner: 'agent',
  source_unavailable: 'system',
  rounds_exhausted: 'system',
  owner_answered: 'owner',
  owner_retry: 'owner',
  checks_exhausted: 'system',
  task_timeout: 'system',
  start_failed: 'system',
  owner_cancelled: 'owner',
};

export const STAGE_CHANGED = 'stage_changed';

export interface TransitionInput {
  readonly cause: TransitionCause;
  readonly at: IsoTime;
  readonly reason?: string;
}

export interface Transitioned {
  readonly task: Task;
  readonly event: TaskEvent;
}

export interface NewTask {
  readonly id: string;
  readonly threadId: string;
  readonly title: string;
  readonly branch: string;
  readonly at: IsoTime;
  /** ADR-0012: the repo the worktree was created against, besides the configured default. */
  readonly targetRepo?: TargetRepo | null;
  /** ADR-0018: `build` unless the task only checks a PR that already exists, or only researches. */
  readonly kind?: TaskKind;
  /** ADR-0018: a `ui_check` task knows its pull request from the start; a `build` task earns one. */
  readonly pr?: PullRequestRef | null;
  /** The model the owner named when asking for the task; else the configured default. */
  readonly model?: TaskModel | null;
  readonly provider?: ProviderName;
}

const ZERO_COUNTERS: TaskCounters = { checkRetries: 0, ciFixRounds: 0, reviewRounds: 0 };

export function createTask(input: NewTask): Task {
  return {
    id: input.id,
    threadId: input.threadId,
    title: input.title,
    kind: input.kind ?? 'build',
    stage: 'Intake',
    resumeStage: null,
    branch: input.branch,
    pr: input.pr ?? null,
    counters: ZERO_COUNTERS,
    workerSessionId: null,
    startedAt: input.at,
    updatedAt: input.at,
    reason: null,
    targetRepo: input.targetRepo ?? null,
    held: false,
    model: input.model ?? null,
    provider: input.provider ?? DEFAULT_PROVIDER,
  };
}

export function canTransition(
  task: Pick<Task, 'stage' | 'resumeStage' | 'kind'>,
  to: TaskStage,
): boolean {
  if (task.stage === 'Blocked') return to === task.resumeStage || to === 'Cancelled';
  // Failed is final for automation; only the owner's retry (checked in `transition`) leaves it.
  if (task.stage === 'Failed') return to === task.resumeStage;
  return transitionsOf(task.kind)[task.stage].includes(to);
}

const REASON_STAGES: readonly TaskStage[] = ['Blocked', 'Failed', 'Cancelled'];

export function transition(task: Task, to: TaskStage, input: TransitionInput): Transitioned {
  if (!canTransition(task, to)) {
    throw new DomainError(
      'illegal_transition',
      `Task ${task.id}: ${task.stage} -> ${to} is not allowed`,
    );
  }
  if (task.stage === 'Failed' && input.cause !== 'owner_retry') {
    throw new DomainError('illegal_transition', `Task ${task.id}: only owner_retry leaves Failed`);
  }
  const freshAttempts =
    input.cause === 'owner_retry' || (task.stage === 'Blocked' && input.cause === 'owner_answered');
  const reason = REASON_STAGES.includes(to) ? (input.reason ?? null) : null;
  const next: Task = {
    ...task,
    stage: to,
    resumeStage: to === 'Blocked' || to === 'Failed' ? task.stage : null,
    // A fresh set of attempts after the owner answers a block or retries a failed stage.
    counters: freshAttempts ? ZERO_COUNTERS : task.counters,
    reason,
    updatedAt: input.at,
  };
  const event = taskEvent(task.id, STAGE_CHANGED, input.at, CAUSE_ACTOR[input.cause], {
    from: task.stage,
    to,
    cause: input.cause,
    reason,
  });
  return { task: next, event };
}

export function attachPullRequest(task: Task, pr: PullRequestRef, at: IsoTime): Task {
  return { ...task, pr, updatedAt: at };
}

export function assignWorkerSession(task: Task, sessionId: string, at: IsoTime): Task {
  return { ...task, workerSessionId: sessionId, updatedAt: at };
}

/** ADR-0030 (amended): the task's next run starts a session of its own, from the artifacts. */
export function releaseWorkerSession(task: Task, at: IsoTime): Task {
  return { ...task, workerSessionId: null, updatedAt: at };
}

/** ADR-0012: names the repo this task's worktree is created in, besides the configured default. */
export function setTargetRepo(task: Task, targetRepo: TargetRepo, at: IsoTime): Task {
  return { ...task, targetRepo, updatedAt: at };
}

/** A finished task has no run left to hold or resume. */
function requireOpen(task: Task, what: string): void {
  if (TERMINAL.includes(task.stage)) {
    throw new DomainError(
      'illegal_transition',
      `Task ${task.id} is ${task.stage}; it cannot be ${what}`,
    );
  }
}

export function holdTask(task: Task, at: IsoTime): Task {
  requireOpen(task, 'put on hold');
  return { ...task, held: true, updatedAt: at };
}

export function resumeTask(task: Task, at: IsoTime): Task {
  requireOpen(task, 'resumed');
  return { ...task, held: false, updatedAt: at };
}

export function setTaskModel(task: Task, model: TaskModel, at: IsoTime): Task {
  requireOpen(task, 'switched to another model');
  return { ...task, model, updatedAt: at };
}

type Limits = JarvisConfig['limits'];

export interface CounterResult<Outcome extends string> {
  readonly task: Task;
  readonly outcome: Outcome;
}

function bump(
  task: Task,
  key: keyof TaskCounters,
  limit: number,
): { task: Task; granted: boolean } {
  if (task.counters[key] >= limit) return { task, granted: false };
  return {
    task: { ...task, counters: { ...task.counters, [key]: task.counters[key] + 1 } },
    granted: true,
  };
}

/** WRK-07: a red check is retried until `checkRetries` is used up, then the task fails. */
export function recordCheckFailure(
  task: Task,
  limits: Pick<Limits, 'checkRetries'>,
): CounterResult<'retry' | 'fail'> {
  const { task: next, granted } = bump(task, 'checkRetries', limits.checkRetries);
  return { task: next, outcome: granted ? 'retry' : 'fail' };
}

/** ADR-0022: a green gate ends the streak `checkRetries` exists to bound. */
export function recordCheckPass(task: Task): Task {
  if (task.counters.checkRetries === 0) return task;
  return { ...task, counters: { ...task.counters, checkRetries: 0 } };
}

/** CI-04: a red CI gets `ciFixRounds` fix rounds, then the task blocks. */
export function recordCiFailure(
  task: Task,
  limits: Pick<Limits, 'ciFixRounds'>,
): CounterResult<'fix' | 'block'> {
  const { task: next, granted } = bump(task, 'ciFixRounds', limits.ciFixRounds);
  return { task: next, outcome: granted ? 'fix' : 'block' };
}

/** CI-05: allowed review comments get `reviewRounds` rounds, then the task blocks. */
export function recordReviewRound(
  task: Task,
  limits: Pick<Limits, 'reviewRounds'>,
): CounterResult<'fix' | 'block'> {
  const { task: next, granted } = bump(task, 'reviewRounds', limits.reviewRounds);
  return { task: next, outcome: granted ? 'fix' : 'block' };
}
