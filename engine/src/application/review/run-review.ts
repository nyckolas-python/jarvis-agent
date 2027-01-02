import {
  baseBranchOf,
  REVIEW_ROLES,
  ReviewerAnswerSchema,
  type JarvisConfig,
  type ReviewRole,
  type TokenUsage,
} from '@jarvis/shared';
import { z } from 'zod';
import {
  applyRound,
  checkConclusions,
  openMusts,
  repoSlug,
  verdictOf,
  type ReviewFinding,
  type ReviewRound,
  type ReviewVerdict,
  type RoleAnswer,
  type Task,
  DEFAULT_PROVIDER,
} from '../../domain/index.js';
import { ForbiddenError } from '../errors.js';
import type { ArtifactStore } from '../ports/artifact-store.js';
import type { BranchPublisher } from '../ports/branch-publisher.js';
import type { ConfigProvider } from '../ports/config-provider.js';
import type {
  ModelFailure,
  ModelProvider,
  ModelProviders,
  ProviderBlock,
} from '../ports/model-provider.js';
import type { RecurringFinding } from '../ports/review-repository.js';
import type { WorktreeManager } from '../ports/worktree-manager.js';
import type { LiveRuns } from '../runs/live-runs.js';
import type { RunIdentity } from '../run-identity.js';
import type { TaskDeps } from '../tasks/deps.js';
import { loadWorkerTask } from '../tasks/guards.js';
import { worktreeFor } from '../tasks/worktree-for.js';
import { transact } from '../transaction.js';
import { reviewerPrompt } from './reviewer-prompt.js';

export const REVIEW_TIMEOUT_MS = 15 * 60_000;
const RECURRING_LIMIT = 10;

export interface RunReviewDeps extends TaskDeps {
  readonly config: ConfigProvider;
  readonly worktrees: WorktreeManager;
  readonly branchPublisher: BranchPublisher;
  readonly artifacts: ArtifactStore;
  readonly providers: ModelProviders;
  readonly liveRuns: LiveRuns;
}

export interface ReviewerFailure {
  readonly role: ReviewRole;
  readonly provider: string;
  readonly reason: ModelFailure;
  readonly detail: string;
  readonly resetsAt?: string;
}

export type RunReviewResult =
  | {
      readonly ok: false;
      readonly reason:
        | 'not_configured'
        | 'wrong_stage'
        | 'already_running'
        | 'dirty_tree'
        | 'no_commits'
        | 'rounds_exhausted';
      readonly detail: string;
    }
  | {
      readonly ok: true;
      readonly round: number;
      /** False: a reviewer gave no valid answer; the round does not count and has no verdict. */
      readonly complete: boolean;
      readonly verdict: ReviewVerdict | null;
      readonly headSha: string;
      readonly findings: readonly ReviewFinding[];
      readonly failures: readonly ReviewerFailure[];
      readonly recurring: readonly RecurringFinding[];
      readonly roundsLeft: number;
    };

type Outcome = { readonly tokens: TokenUsage } & (
  | { readonly ok: true; readonly answer: RoleAnswer }
  | { readonly ok: false; readonly failure: ReviewerFailure }
);

const NO_TOKENS: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const add = (a: TokenUsage, b: TokenUsage | null): TokenUsage =>
  b === null
    ? a
    : {
        input: a.input + b.input,
        output: a.output + b.output,
        cacheRead: a.cacheRead + b.cacheRead,
        cacheWrite: a.cacheWrite + b.cacheWrite,
      };

/** One repeat for an answer out of format, a timeout or an outage; none for a login or a quota. */
const RETRIED: ReadonlySet<ModelFailure> = new Set(['malformed', 'timeout', 'unavailable']);

/**
 * ADR-0037: one cross-review round. The engine starts both reviewers on the worktree's HEAD,
 * validates what they answer and keeps the register; the worker only reads the result.
 */
export class RunReview {
  private readonly running = new Set<string>();

  constructor(private readonly deps: RunReviewDeps) {}

  async execute(identity: RunIdentity): Promise<RunReviewResult> {
    const taskId = identity.taskId;
    if (taskId === undefined || identity.role !== 'worker') {
      throw new ForbiddenError('this tool is only available to a worker run of a task');
    }
    if (this.running.has(taskId)) {
      return refuse('already_running', 'A review of this task is running; wait for it.');
    }
    this.running.add(taskId);
    // A cancelled or ended worker run takes its reviewers with it.
    const abort = new AbortController();
    const unsubscribe = this.deps.liveRuns.onEnd(identity.runId, () => abort.abort());
    try {
      return await this.run(identity, abort.signal);
    } finally {
      unsubscribe();
      this.running.delete(taskId);
    }
  }

  private async run(identity: RunIdentity, signal: AbortSignal): Promise<RunReviewResult> {
    const { deps } = this;
    const config: JarvisConfig = deps.config.current();
    const review = config.review;
    if (review === undefined) {
      return refuse(
        'not_configured',
        'There is no `review` section in the config: use the reviewer subagent as usual.',
      );
    }
    const task = await transact(deps, (tx) => loadWorkerTask(tx, identity));
    if (task.kind !== 'build') {
      return refuse('wrong_stage', 'run_review works on a build task only.');
    }

    await worktreeFor(deps.worktrees, task);
    const base = baseOf(config, task);
    const status = await deps.branchPublisher.status(task.id, base, {
      sandboxed: task.provider !== DEFAULT_PROVIDER,
    });
    if (status.dirtyFiles.length > 0) {
      return refuse('dirty_tree', 'Commit the changes first: reviewers judge a commit.');
    }
    if (status.commitsAhead === 0) {
      return refuse('no_commits', 'There is nothing to review beyond the base branch.');
    }

    const { rounds, findings } = await transact(deps, async (tx) => ({
      rounds: await tx.reviews.listRounds(task.id),
      findings: await tx.reviews.listFindings(task.id),
    }));
    const closed = rounds.filter((r) => r.status === 'closed').length;
    const max = config.limits.reviewRounds;
    if (closed >= max) {
      const musts = openMusts(findings).map((f) => f.id);
      return refuse(
        'rounds_exhausted',
        `All ${max} review rounds are used. Open must findings: ${musts.join(', ') || 'none'}. Call open_pr.`,
      );
    }

    const headSha = await deps.branchPublisher.headSha(task.id);
    const worktree = await worktreeFor(deps.worktrees, task);
    const spec = (await deps.artifacts.read(task.id, 'spec.md')).content;
    // A diff too large for git's output buffer must not block the review: name the files instead.
    const diff = await deps.branchPublisher
      .diff(task.id, base)
      .catch(() => `The diff is too large. Read these files:\n${status.changedFiles.join('\n')}`);
    const open = findings.filter((f) => f.status === 'open');
    const openIds = open.map((f) => f.id);
    const startedAt = deps.clock.now();

    // Before either reviewer spends a token: a round that cannot be completed is not started.
    const blocks = await this.blocks(review, signal);
    const outcomes = await Promise.all(
      REVIEW_ROLES.map((role) => {
        if (blocks.size > 0) return notStarted(role, review[role], blocks);
        return this.ask({
          role,
          ...review[role],
          cwd: worktree.path,
          prompt: reviewerPrompt({ role, spec, diff, open }),
          openIds,
          signal,
        });
      }),
    );

    const failures = outcomes.flatMap((o) => (o.ok ? [] : [o.failure]));
    const answers = outcomes.flatMap((o) => (o.ok ? [o.answer] : []));
    // Both must have judged the commit that is still there.
    const complete =
      failures.length === 0 && (await deps.branchPublisher.headSha(task.id)) === headSha;
    const number = closed + 1;
    const next = complete
      ? applyRound({ taskId: task.id, number, existing: findings, answers })
      : [...findings];
    const verdict = complete ? verdictOf(next) : null;
    const round: ReviewRound = {
      id: `${task.id}:${rounds.length + 1}`,
      taskId: task.id,
      number,
      headSha,
      status: complete ? 'closed' : 'incomplete',
      verdict,
      reviewers: REVIEW_ROLES.map((role) => ({
        role,
        ...review[role],
        model: review[role].model ?? DEFAULT_MODEL,
        outcome: failures.find((f) => f.role === role)?.reason ?? 'ok',
      })),
      tokens: outcomes.reduce((sum, o) => add(sum, o.tokens), NO_TOKENS),
      startedAt,
    };

    const recurring = await transact(deps, async (tx, outbox) => {
      await tx.reviews.addRound(round);
      if (complete) await tx.reviews.saveFindings(next);
      await deps.writer.note(tx, task.id, 'cross_review_round', 'system', {
        number,
        status: round.status,
        verdict,
        headSha,
      });
      // A foreign CLI's limit and login are one for every slot and last past a round: one message per task.
      // Announced pairs include this round's own, for two slots of one such provider.
      const told = new Set(
        rounds.flatMap((r) => r.reviewers.map((x) => `${scopeOf(x)}:${x.outcome}`)),
      );
      for (const failure of failures) {
        const model = review[failure.role].model ?? DEFAULT_MODEL;
        const key = `${scopeOf({ provider: failure.provider, model })}:${failure.reason}`;
        const repeat = failure.provider !== 'claude' && told.has(key);
        told.add(key);
        const text = repeat ? null : ownerNotice(task.id, failure);
        if (text === null) continue;
        await deps.messages.post(tx, outbox, {
          threadId: task.threadId,
          taskId: task.id,
          kind: 'system',
          body: { text },
        });
      }
      return tx.reviews.recurring(task.id, RECURRING_LIMIT);
    });

    return {
      ok: true,
      round: number,
      complete,
      verdict,
      headSha,
      findings: next,
      failures,
      recurring,
      roundsLeft: max - closed - (complete ? 1 : 0),
    };
  }

  private async blocks(
    review: NonNullable<JarvisConfig['review']>,
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, ProviderBlock>> {
    const found = new Map<string, ProviderBlock>();
    // One check per provider and model: agy keeps a separate quota for each group of models.
    const slots = new Map(REVIEW_ROLES.map((role) => [slotKey(review[role]), review[role]]));
    for (const [key, { provider, model }] of slots) {
      // A failed check is no verdict: the run itself then tells.
      const block = await this.deps.providers[provider]
        ?.checkQuota?.(signal, model)
        .catch(() => null);
      if (block) found.set(key, block);
    }
    return found;
  }

  /** One reviewer, with its one repeat. */
  private async ask(input: {
    readonly role: ReviewRole;
    readonly provider: 'claude' | 'codex' | 'agy';
    readonly model?: string | undefined;
    readonly cwd: string;
    readonly prompt: string;
    readonly openIds: readonly string[];
    readonly signal: AbortSignal;
  }): Promise<Outcome> {
    const { role, provider, model, cwd, prompt, openIds, signal } = input;
    const adapter: ModelProvider | undefined = this.deps.providers[provider];
    let tokens = NO_TOKENS;
    let failure: ReviewerFailure = {
      role,
      provider,
      reason: 'unavailable',
      detail: `the provider ${provider} is not available in this engine`,
    };
    if (adapter === undefined) return { ok: false, tokens, failure };

    // The claude CLI rejects a schema that names the draft 2020-12 meta-schema.
    const jsonSchema = z.toJSONSchema(ReviewerAnswerSchema, { io: 'input' });
    delete jsonSchema.$schema;
    let correction = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await adapter.run({
        cwd,
        prompt: prompt + correction,
        jsonSchema,
        ...(model === undefined ? {} : { model }),
        timeoutMs: REVIEW_TIMEOUT_MS,
        signal,
      });
      tokens = add(tokens, result.tokens);
      if (result.status === 'ok') {
        const parsed = ReviewerAnswerSchema.safeParse(result.output);
        const problem = parsed.success
          ? checkConclusions(parsed.data, openIds)
          : z.prettifyError(parsed.error).slice(0, 1000);
        if (parsed.success && problem === null) {
          return {
            ok: true,
            tokens,
            answer: { role, provider, model: model ?? DEFAULT_MODEL, answer: parsed.data },
          };
        }
        failure = { role, provider, reason: 'malformed', detail: problem ?? 'unreadable answer' };
      } else {
        const { status, detail, resetsAt } = result;
        failure = {
          role,
          provider,
          reason: status,
          detail,
          ...(resetsAt === undefined ? {} : { resetsAt }),
        };
      }
      if (signal.aborted || !RETRIED.has(failure.reason)) break;
      correction =
        failure.reason === 'malformed'
          ? `\n\nYour previous answer was rejected: ${failure.detail}`
          : '';
    }
    return { ok: false, tokens, failure };
  }
}

/** What a round records for a slot that leaves the model to the provider. */
const DEFAULT_MODEL = 'default';

const STOP =
  'Do not call run_review again: ask the owner to wait or to change `review` in the config.';

type Slot = NonNullable<JarvisConfig['review']>[ReviewRole];

const slotKey = (slot: Slot): string => `${slot.provider}:${slot.model ?? ''}`;

/** What one owner notice covers: agy keeps a quota per group of models, the others have one. */
const scopeOf = (slot: { readonly provider: string; readonly model: string }): string =>
  slot.provider === 'agy' ? `${slot.provider}:${slot.model}` : slot.provider;

function notStarted(
  role: ReviewRole,
  slot: Slot,
  blocks: ReadonlyMap<string, ProviderBlock>,
): Outcome {
  const { provider } = slot;
  const block = blocks.get(slotKey(slot));
  const failure: ReviewerFailure =
    block === undefined
      ? {
          role,
          provider,
          reason: 'unavailable',
          detail: `not started: the other reviewer cannot run. ${STOP}`,
        }
      : {
          role,
          provider,
          reason: block.status,
          detail: `${block.detail}. ${STOP}`,
          ...(block.resetsAt === undefined ? {} : { resetsAt: block.resetsAt }),
        };
  return { ok: false, tokens: NO_TOKENS, failure };
}

const refuse = (
  reason: Extract<RunReviewResult, { ok: false }>['reason'],
  detail: string,
): RunReviewResult => ({ ok: false, reason, detail });

const baseOf = (config: JarvisConfig, task: Task): string =>
  baseBranchOf(config, task.targetRepo ? repoSlug(task.targetRepo) : null);

const LOGIN: Readonly<Record<string, string>> = {
  claude: 'claude /login',
  codex: 'codex login',
  agy: 'agy login',
};

/** What the owner can act on; other failures are the worker's to report. */
function ownerNotice(taskId: string, failure: ReviewerFailure): string | null {
  const who = `${taskId}: the ${failure.role} reviewer (${failure.provider})`;
  if (failure.reason === 'not_logged_in') {
    return `${who} is not logged in. Run \`${LOGIN[failure.provider]}\` on the engine's machine.`;
  }
  if (failure.reason === 'quota') {
    const when = failure.resetsAt === undefined ? '' : ` It resets at ${failure.resetsAt}.`;
    return `${who} has used up its limit.${when} Wait, or change \`review.${failure.role}\` in the config.`;
  }
  return null;
}
