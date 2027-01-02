import type { ProviderName, Role, RunEvent, TaskKind, TokenUsage } from '@jarvis/shared';
import type { RunOutcome, SubscriptionLimits } from '../../domain/index.js';

/** A normalised stream-json line before the engine stamps it with `seq`, `runId` and `at`. */
export type RunEventBody = RunEvent extends infer E
  ? E extends RunEvent
    ? Omit<E, 'seq' | 'runId' | 'at'>
    : never
  : never;

/**
 * Everything one agent process needs to be started. The adapter (infrastructure) turns it into
 * argv, environment and run files; the application knows no flags (ADR-0003, ADR-0009).
 */
export interface RunSpec {
  readonly runId: string;
  readonly role: Role;
  /** Which executor runs it; left out means the default (claude). */
  readonly provider?: ProviderName;
  /** The worktree for a worker, the repository for the dispatcher. */
  readonly cwd: string;
  readonly firstMessage: string;
  /** The CLI's own session id from an earlier run of the same session. */
  readonly resumeSessionId?: string;
  readonly model: string;
  readonly maxTurns: number;
  /** Absent for a provider that cannot cap spending. */
  readonly maxBudgetUsd?: number;
  /** Proves the run's identity to the MCP server (ADR-0004). */
  readonly runToken: string;
  /** Workers take owner input while they run, so their stdin stays open. */
  readonly keepStdinOpen: boolean;
  readonly taskId?: string;
  /** ADR-0018: a `ui_check` stands on a head the owner may not have written; its settings are not ours to load. */
  readonly taskKind?: TaskKind;
  /** The base branch of the task's repo; pushes to it are denied like those to `repo.baseBranch`. */
  readonly baseBranch?: string;
  /** ADR-0014: where Playwright MCP writes the UI check's screenshots; workers only. */
  readonly screenshotsDir?: string;
  readonly threadId: string;
  /** Jarvis's session row (not the CLI's id); labels the run's telemetry (ADR-0016). */
  readonly sessionId: string;
}

/**
 * What the adapter reports. Calls for one run arrive in order; the adapter should await each one.
 * Implementations never reject: failures are logged by the application.
 */
export interface RunListener {
  event(body: RunEventBody): Promise<void>;
  /** The CLI told us its session id (stored for `--resume`). */
  session(providerSessionId: string): Promise<void>;
  /** An assistant message's token usage; repeats of one `messageId` carry the same usage (last one wins). */
  usage(messageId: string, usage: TokenUsage): Promise<void>;
  /** The CLI reported the subscription's limits. */
  subscriptionLimits(limits: SubscriptionLimits): Promise<void>;
  /** The process ended. Called exactly once, after the last event. */
  exit(outcome: RunOutcome): Promise<void>;
}

export interface RunHandle {
  /**
   * Write an owner message to the live process. `false`: the run is ending and did not take it, so
   * it stays queued for the next one.
   */
  send(text: string): boolean | void;
  /** Ask the process to end; the listener then receives `exit({ type: 'stopped' })`. */
  stop(): Promise<void>;
}

export interface AgentRunner {
  start(spec: RunSpec, listener: RunListener): RunHandle;
}
