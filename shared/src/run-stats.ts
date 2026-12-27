import { z } from 'zod';
import { IsoDateSchema, TaskIdSchema, TokenUsageSchema } from './common.js';
import { TaskKindSchema, TaskStageSchema } from './enums.js';

/**
 * ADR-0034: what `task_stats` and `period_stats` answer a research worker. Counts, hours, costs and
 * codes only; the few free-text fields are shortened and masked by the engine. Hours are rounded to
 * 0.1, cost to 0.01 USD, tokens are whole.
 */

export const RUN_STATS_SECTIONS = ['runs', 'questions', 'rounds', 'errors'] as const;
export const RunStatsSectionSchema = z.enum(RUN_STATS_SECTIONS);
export type RunStatsSection = z.infer<typeof RunStatsSectionSchema>;

/** At most this many items in one section list; the rest is counted in `omitted`. */
export const RUN_STATS_SECTION_LIMIT = 50;
export const PERIOD_STATS_DEFAULT_DAYS = 30;
export const PERIOD_STATS_MAX_DAYS = 366;

export const RunStatsRefusalSchema = z.object({
  ok: z.literal(false),
  reason: z.enum(['wrong_kind', 'unknown_task', 'invalid_window']),
  detail: z.string(),
});
export type RunStatsRefusal = z.infer<typeof RunStatsRefusalSchema>;

const Hours = z.number().min(0);
const Usd = z.number().min(0);
const Count = z.number().int().min(0);
const CountMap = z.record(z.string(), Count);

const RunFiguresSchema = z.object({
  runs: Count,
  turns: Count,
  costUsd: Usd,
  tokens: TokenUsageSchema,
});

export const TaskStatsSummarySchema = z.object({
  ok: z.literal(true),
  task: z.object({
    id: TaskIdSchema,
    kind: TaskKindSchema,
    stage: TaskStageSchema,
    title: z.string(),
    startedAt: IsoDateSchema,
    /** When the task reached Done, Failed or Cancelled; null while it is open. */
    endedAt: IsoDateSchema.nullable(),
    wallHours: Hours,
  }),
  /** Per stage, in the order first entered. `open` when the task is in it now (counted until now). */
  stages: z.array(
    z.object({ stage: TaskStageSchema, hours: Hours, stays: Count, open: z.boolean() }),
  ),
  longestStay: z
    .object({
      stage: TaskStageSchema,
      hours: Hours,
      enteredAt: IsoDateSchema,
      /** The `stage_changed` cause that entered it (`ask_owner`, `ci_failed`, …). */
      cause: z.string().nullable(),
      open: z.boolean(),
    })
    .nullable(),
  runs: RunFiguresSchema.extend({
    sessions: Count,
    /** Resolved model ids (keys of `model_usage`). */
    models: z.array(z.string()),
    stopReasons: CountMap,
    /** Phase = the task's stage when the run started. */
    byPhase: z.array(RunFiguresSchema.extend({ phase: TaskStageSchema.nullable() })),
  }),
  questions: z.object({
    /** Blocked stays whose cause was `ask_owner`. */
    count: Count,
    /** Every Blocked stay, whatever its cause. */
    blockedStays: Count,
    answered: Count,
    waitHours: Hours,
    permissionCards: Count,
    permissionWaitHours: Hours,
  }),
  rounds: z.object({
    checkAttempts: Count,
    checksFailed: Count,
    ciRuns: Count,
    ciFailed: Count,
    ciReruns: Count,
    ciFixRounds: Count,
    reviewRounds: Count,
  }),
  errors: z.object({
    runsNotSuccess: Count,
    toolErrors: Count,
    permissionDenied: Count,
    permissionTimedOut: Count,
    jarvisRefusals: Count,
    journalErrors: Count,
  }),
  sections: z.array(RunStatsSectionSchema),
});
export type TaskStatsSummary = z.infer<typeof TaskStatsSummarySchema>;

const listOf = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), omitted: Count });

export const TaskStatsRunsSchema = z.object({
  ok: z.literal(true),
  task: TaskIdSchema,
  section: z.literal('runs'),
  runs: listOf(
    z.object({
      id: z.string(),
      role: z.string(),
      phase: TaskStageSchema.nullable(),
      startedAt: IsoDateSchema,
      minutes: Hours.nullable(),
      models: z.array(z.string()),
      turns: Count,
      costUsd: Usd,
      tokens: TokenUsageSchema,
      status: z.string(),
      stopReason: z.string().nullable(),
      error: z.string().nullable(),
    }),
  ),
});

export const TaskStatsQuestionsSchema = z.object({
  ok: z.literal(true),
  task: TaskIdSchema,
  section: z.literal('questions'),
  blocked: listOf(
    z.object({
      at: IsoDateSchema,
      cause: z.string().nullable(),
      /** The question as the agent or the engine wrote it; never the owner's answer. */
      question: z.string().nullable(),
      answered: z.boolean(),
      waitHours: Hours,
      /** The stage it went to next (null while still Blocked). */
      then: TaskStageSchema.nullable(),
    }),
  ),
  permissions: listOf(
    z.object({
      at: IsoDateSchema,
      tool: z.string(),
      outcome: z.string(),
      waitHours: Hours.nullable(),
    }),
  ),
});

export const TaskStatsRoundsSchema = z.object({
  ok: z.literal(true),
  task: TaskIdSchema,
  section: z.literal('rounds'),
  events: listOf(
    z.object({
      at: IsoDateSchema,
      type: z.enum([
        'checks_started',
        'checks_passed',
        'checks_failed',
        'check_skipped',
        'check_preexisting',
        'ci_completed',
        'ci_rerun',
        'ci_fix_round',
        'review_round',
        'worker_input',
      ]),
      attempt: Count.optional(),
      round: Count.optional(),
      max: Count.optional(),
      conclusion: z.string().optional(),
      /** Commands of a failed gate attempt, or the one skipped / red-on-main command. */
      commands: z.array(z.string()).optional(),
      /** Names of the failed CI checks; null on rows written before they were recorded. */
      failedChecks: z.array(z.string()).nullable().optional(),
      /** What made the engine wake the worker (`ci_failed`, `review_comment`, …). */
      cause: z.string().optional(),
    }),
  ),
});

export const TaskStatsErrorsSchema = z.object({
  ok: z.literal(true),
  task: TaskIdSchema,
  section: z.literal('errors'),
  runs: listOf(
    z.object({
      id: z.string(),
      phase: TaskStageSchema.nullable(),
      status: z.string(),
      stopReason: z.string().nullable(),
      error: z.string().nullable(),
    }),
  ),
  tools: z.array(
    z.object({
      tool: z.string(),
      errors: Count,
      permissionDenied: Count,
      permissionTimedOut: Count,
    }),
  ),
  jarvisRefusals: z.array(z.object({ tool: z.string(), reason: z.string(), count: Count })),
  journal: CountMap,
});

export type TaskStatsRuns = z.infer<typeof TaskStatsRunsSchema>;
export type TaskStatsQuestions = z.infer<typeof TaskStatsQuestionsSchema>;
export type TaskStatsRounds = z.infer<typeof TaskStatsRoundsSchema>;
export type TaskStatsErrors = z.infer<typeof TaskStatsErrorsSchema>;
export type TaskStatsSection = TaskStatsRuns | TaskStatsQuestions | TaskStatsRounds | TaskStatsErrors;

const CauseSchema = z.object({ cause: z.string(), count: Count, hours: Hours });

export const PeriodStatsSchema = z.object({
  ok: z.literal(true),
  from: IsoDateSchema,
  to: IsoDateSchema,
  tasks: z.object({
    count: Count,
    byKind: CountMap,
    /** `Done`, `Failed`, `Cancelled` or `open`. */
    byEnd: CountMap,
  }),
  /** Null when there is nothing to take a median of. Wall hours: closed tasks only. */
  medians: z.object({
    costUsd: Usd.nullable(),
    runs: z.number().nullable(),
    turns: z.number().nullable(),
    wallHoursClosed: Hours.nullable(),
    blockedHours: Hours.nullable(),
    questions: z.number().nullable(),
  }),
  top: z.object({
    costly: z.array(
      z.object({ id: TaskIdSchema, kind: TaskKindSchema, costUsd: Usd, runs: Count }),
    ),
    longest: z.array(z.object({ id: TaskIdSchema, wallHours: Hours, open: z.boolean() })),
    blocked: z.array(z.object({ id: TaskIdSchema, blockedHours: Hours, stays: Count })),
  }),
  blockedCauses: z.array(CauseSchema),
  failedCauses: z.array(
    z.object({ cause: z.string(), count: Count, reasons: z.array(z.string()) }),
  ),
  stopReasons: CountMap,
  toolFailures: z.array(
    z.object({ tool: z.string(), errors: Count, refusals: Count }),
  ),
});
export type PeriodStats = z.infer<typeof PeriodStatsSchema>;
