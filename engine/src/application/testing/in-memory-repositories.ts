import type { ProviderName } from '@jarvis/shared';
import {
  ROLES,
  RUN_STEP_TOOLS,
  type Role,
  type RunEvent,
  type TaskStage,
  type UsageGroupBy,
} from '@jarvis/shared';
import {
  budgetTokens,
  findingSeq,
  isActive,
  isAnswered,
  isCard,
  type Message,
  type ReviewFinding,
  type ReviewRound,
  type Run,
  type SubscriptionLimits,
  type Task,
} from '../../domain/index.js';
import type { RunEventBody } from '../ports/agent-runner.js';
import type { ReviewRepository } from '../ports/review-repository.js';
import type {
  RunTotals,
  UsageAggregate,
  UsageBreakdown,
  UsageFigures,
  UsageGroup,
  UsageWindow,
} from '../ports/run-repository.js';
import type { JournalEntry, JournalRepository } from '../ports/journal-repository.js';
import type { MessageRepository } from '../ports/message-repository.js';
import type { PermissionRepository } from '../ports/permission-repository.js';
import {
  JARVIS_REFUSAL_OK,
  JARVIS_REFUSAL_REASON,
  JARVIS_TOOL_PREFIX,
  type RunRepository,
  type ToolFailure,
} from '../ports/run-repository.js';
import type { SessionRepository } from '../ports/session-repository.js';
import type { TaskRepository } from '../ports/task-repository.js';
import type { ThreadRepository } from '../ports/thread-repository.js';
import type { ProviderLimitsRepository } from '../ports/provider-limits-repository.js';
import type { BudgetResetRepository } from '../ports/budget-reset-repository.js';
import type { Repositories } from '../ports/unit-of-work.js';
import type { WatchRepository } from '../ports/watch-repository.js';
import type { InMemoryDatabase } from './in-memory-database.js';

const byTime = (a: { at: string }, b: { at: string }): number => a.at.localeCompare(b.at);

class InMemoryThreadRepository implements ThreadRepository {
  constructor(private readonly db: InMemoryDatabase) {}
  get = async (id: string) => this.db.tables.threads.get(id) ?? null;
  lock = async (id: string) => this.get(id);
  save = async (thread: Parameters<ThreadRepository['save']>[0]) => {
    this.db.tables.threads.set(thread.id, thread);
  };
  list = async () =>
    [...this.db.tables.threads.values()].sort(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
    );
  deleteWithContents = async (threadId: string) => {
    const t = this.db.tables;
    const taskIds = new Set(
      [...t.tasks.values()].filter((x) => x.threadId === threadId).map((x) => x.id),
    );
    const runIds = new Set(
      [...t.runs.values()].filter((r) => r.threadId === threadId).map((r) => r.id),
    );
    for (const id of runIds) {
      t.runEvents.delete(id);
      t.runs.delete(id);
    }
    for (const [id, p] of t.permissions) if (p.threadId === threadId) t.permissions.delete(id);
    for (const [id, s] of t.sessions) if (s.threadId === threadId) t.sessions.delete(id);
    for (const id of taskIds) t.watches.delete(id);
    t.journal = t.journal.filter((e) => !taskIds.has(e.taskId));
    t.reviewRounds = t.reviewRounds.filter((r) => !taskIds.has(r.taskId));
    t.reviewFindings = t.reviewFindings.filter((f) => !taskIds.has(f.taskId));
    for (const [id, m] of t.messages) if (m.threadId === threadId) t.messages.delete(id);
    for (const id of taskIds) t.tasks.delete(id);
    t.threads.delete(threadId);
  };
}

const isOwnerQueued = (m: Message): boolean => m.kind === 'owner' && m.body.delivery === 'queued';

class InMemoryMessageRepository implements MessageRepository {
  constructor(private readonly db: InMemoryDatabase) {}

  private all(): Message[] {
    return [...this.db.tables.messages.values()];
  }

  get = async (id: string) => this.db.tables.messages.get(id) ?? null;
  delete = async (id: string) => {
    this.db.tables.messages.delete(id);
  };
  add = async (message: Message) => {
    this.db.tables.messages.set(message.id, message);
  };
  save = async (message: Message) => {
    this.db.tables.messages.set(message.id, message);
  };
  permissionCardOf = async (permissionId: string) =>
    this.all().find((m) => m.kind === 'permission' && m.body.permissionId === permissionId) ?? null;
  statusCardOf = async (taskId: string) =>
    this.all().find((m) => m.kind === 'status' && m.taskId === taskId) ?? null;
  openCards = async (taskId: string) =>
    this.all()
      .filter((m) => m.taskId === taskId && isCard(m) && !isAnswered(m))
      .sort(byTime);
  queuedWorkerInput = async (taskId: string) =>
    this.all()
      .filter((m) => m.taskId === taskId && isOwnerQueued(m))
      .sort(byTime);
  queuedDispatcherInput = async (threadId: string) =>
    this.all()
      .filter((m) => m.threadId === threadId && m.taskId === null && isOwnerQueued(m))
      .sort(byTime);
  threadsWithQueuedDispatcherInput = async () => [
    ...new Set(
      this.all()
        .filter((m) => m.taskId === null && isOwnerQueued(m))
        .sort(byTime)
        .map((m) => m.threadId),
    ),
  ];
  listByThread = async (threadId: string) =>
    this.all()
      .filter((m) => m.threadId === threadId)
      .sort(byTime);
  threadsWithOpenCards = async () => [
    ...new Set(
      this.all()
        .filter((m) => isCard(m) && !isAnswered(m))
        .filter((m) => this.db.tables.tasks.get(m.taskId ?? '')?.stage !== 'Cancelled')
        .sort(byTime)
        .map((m) => m.threadId),
    ),
  ];
}

class InMemoryTaskRepository implements TaskRepository {
  constructor(private readonly db: InMemoryDatabase) {}
  get = async (id: string) => this.db.tables.tasks.get(id) ?? null;
  save = async (task: Task) => {
    this.db.tables.tasks.set(task.id, task);
  };
  nextId = async () => this.db.nextTaskId();
  activeForThread = async (threadId: string) =>
    [...this.db.tables.tasks.values()].find((t) => t.threadId === threadId && isActive(t)) ?? null;
  listActive = async () =>
    [...this.db.tables.tasks.values()]
      .filter(isActive)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  listAll = async () =>
    [...this.db.tables.tasks.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  listByThread = async (threadId: string) =>
    [...this.db.tables.tasks.values()]
      .filter((t) => t.threadId === threadId)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

class InMemoryJournalRepository implements JournalRepository {
  constructor(private readonly db: InMemoryDatabase) {}
  append = async (event: Parameters<JournalRepository['append']>[0]) => {
    this.db.tables.journal.push(event);
  };
  /** Transactions run one at a time here: nothing to hold. */
  lock = async (): Promise<void> => undefined;
  list = async (taskId: string) => this.db.tables.journal.filter((e) => e.taskId === taskId);
  ofTypesSince = async (types: readonly string[], since: string) =>
    this.db.tables.journal.filter((e) => types.includes(e.type) && e.at >= since);

  /** `seq` is the 1-based position in the journal, like a bigserial. */
  private numbered(): JournalEntry[] {
    return this.db.tables.journal.map((event, index) => ({ ...event, seq: index + 1 }));
  }

  entries = async (taskId: string) => this.numbered().filter((e) => e.taskId === taskId);
  recent = async (limit: number) => this.numbered().reverse().slice(0, limit);
}

class InMemorySessionRepository implements SessionRepository {
  constructor(private readonly db: InMemoryDatabase) {}
  get = async (id: string) => this.db.tables.sessions.get(id) ?? null;
  save = async (session: Parameters<SessionRepository['save']>[0]) => {
    this.db.tables.sessions.set(session.id, session);
  };
  dispatcherOf = async (threadId: string) =>
    [...this.db.tables.sessions.values()].find(
      (s) => s.role === 'dispatcher' && s.threadId === threadId,
    ) ?? null;
}

class InMemoryRunRepository implements RunRepository {
  constructor(private readonly db: InMemoryDatabase) {}
  get = async (id: string) => this.db.tables.runs.get(id) ?? null;
  save = async (run: Parameters<RunRepository['save']>[0]) => {
    this.db.tables.runs.set(run.id, run);
  };
  listRunning = async () => [...this.db.tables.runs.values()].filter((r) => r.status === 'running');
  listByTask = async (taskId: string) =>
    [...this.db.tables.runs.values()]
      .filter((r) => r.taskId === taskId)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  listBySession = async (sessionId: string) =>
    [...this.db.tables.runs.values()]
      .filter((r) => r.sessionId === sessionId)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  latestOfRole = async (role: Role) =>
    [...this.db.tables.runs.values()]
      .filter((r) => r.role === role)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] ?? null;
  totalsByTask = async () => {
    const totals = new Map<string, RunTotals>();
    for (const run of this.db.tables.runs.values()) {
      if (run.taskId === null) continue;
      const known = totals.get(run.taskId) ?? { runCount: 0, costUsd: 0, tokens: 0 };
      const { input, output, cacheWrite, cacheRead } = run.usage;
      totals.set(run.taskId, {
        runCount: known.runCount + 1,
        costUsd: known.costUsd + run.costUsd,
        tokens: known.tokens + input + output + cacheWrite + cacheRead,
      });
    }
    for (const round of this.db.tables.reviewRounds) {
      const known = totals.get(round.taskId);
      if (known === undefined) continue;
      const { input, output, cacheWrite, cacheRead } = round.tokens;
      totals.set(round.taskId, {
        ...known,
        tokens: known.tokens + input + output + cacheWrite + cacheRead,
      });
    }
    return totals;
  };
  tokensSince = async (since: string) =>
    [
      ...[...this.db.tables.runs.values()].map((r) => ({ at: r.startedAt, usage: r.usage })),
      ...this.db.tables.reviewRounds.map((r) => ({ at: r.startedAt, usage: r.tokens })),
    ]
      .filter((r) => r.at >= since)
      .reduce((sum, r) => sum + budgetTokens(r.usage), 0);
  usageSince = async (since: string): Promise<UsageBreakdown> => {
    const byRole = Object.fromEntries(ROLES.map((role) => [role, 0])) as Record<Role, number>;
    const byTask = new Map<string, number>();
    for (const run of this.db.tables.runs.values()) {
      if (run.startedAt < since) continue;
      byRole[run.role] += run.costUsd;
      if (run.taskId !== null) byTask.set(run.taskId, (byTask.get(run.taskId) ?? 0) + run.costUsd);
    }
    return {
      byRole,
      byTask: [...byTask.entries()]
        .map(([taskId, costUsd]) => ({ taskId, costUsd }))
        .sort((a, b) => b.costUsd - a.costUsd || a.taskId.localeCompare(b.taskId)),
    };
  };
  recentModelIds = async (limit: number): Promise<readonly string[]> => {
    const lastUsed = new Map<string, string>();
    for (const run of this.db.tables.runs.values()) {
      for (const id of Object.keys(run.modelUsage)) {
        const seen = lastUsed.get(id);
        if (seen === undefined || run.startedAt > seen) lastUsed.set(id, run.startedAt);
      }
    }
    return [...lastUsed.entries()]
      .sort((a, b) => b[1].localeCompare(a[1]) || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([id]) => id);
  };
  usageReport = async (window: UsageWindow, groupBy: UsageGroupBy): Promise<UsageAggregate> => {
    // The same grouping the SQL does, written the obvious way so the contract test compares the two.
    interface Part {
      readonly key: string;
      readonly run: Run;
      readonly tokens: Run['usage'];
      readonly costUsd: number;
      readonly turns: number;
      readonly durationMs: number;
    }
    const start = Date.parse(window.from);
    const end = Date.parse(window.to);
    const inWindow = [...this.db.tables.runs.values()].filter((r) => {
      const at = Date.parse(r.startedAt);
      return at >= start && at < end;
    });
    const wholeRun = (run: Run, key: string): Part => ({
      key,
      run,
      tokens: run.usage,
      costUsd: run.costUsd,
      turns: run.turns,
      durationMs:
        run.finishedAt === null ? 0 : Date.parse(run.finishedAt) - Date.parse(run.startedAt),
    });
    const figures = (parts: readonly Part[]): UsageFigures => {
      const stopReasons: Record<string, number> = {};
      const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      for (const part of parts) {
        const reason =
          part.run.status === 'running' ? 'running' : (part.run.stopReason ?? 'unknown');
        stopReasons[reason] = (stopReasons[reason] ?? 0) + 1;
        tokens.input += part.tokens.input;
        tokens.output += part.tokens.output;
        tokens.cacheRead += part.tokens.cacheRead;
        tokens.cacheWrite += part.tokens.cacheWrite;
      }
      return {
        runs: parts.length,
        costUsd: parts.reduce((sum, p) => sum + p.costUsd, 0),
        turns: parts.reduce((sum, p) => sum + p.turns, 0),
        tokens,
        stopReasons,
        durationMs: parts.reduce((sum, p) => sum + p.durationMs, 0),
      };
    };
    const parts: Part[] = inWindow.flatMap((run): Part[] => {
      switch (groupBy) {
        case 'day':
          return [wholeRun(run, run.startedAt.slice(0, 10))];
        case 'session':
          return [wholeRun(run, run.sessionId)];
        case 'task':
          return run.taskId === null ? [] : [wholeRun(run, run.taskId)];
        case 'model':
          return Object.entries(run.modelUsage).map(([model, usage]) => ({
            key: model,
            run,
            tokens: usage,
            costUsd: usage.costUsd,
            turns: 0,
            durationMs: 0,
          }));
      }
    });
    const byKey = new Map<string, Part[]>();
    for (const part of parts) byKey.set(part.key, [...(byKey.get(part.key) ?? []), part]);
    const rows = [...byKey.entries()].map(([key, group]): UsageGroup => {
      const first = group[0]!.run;
      const base = { key, ...figures(group) };
      if (groupBy === 'session') {
        return { ...base, role: first.role, threadId: first.threadId, taskId: first.taskId };
      }
      if (groupBy === 'task') {
        return { ...base, stage: this.db.tables.tasks.get(key)!.stage as TaskStage };
      }
      return base;
    });
    rows.sort((a, b) =>
      groupBy === 'day'
        ? a.key.localeCompare(b.key)
        : b.costUsd - a.costUsd || a.key.localeCompare(b.key),
    );
    return { rows, total: figures(inWindow.map((run) => wholeRun(run, ''))) };
  };
  lastEvent = async (runId: string) => this.db.tables.runEvents.get(runId)?.at(-1) ?? null;
  lastEventsOfKinds = async (runId: string, kinds: readonly RunEvent['kind'][], limit: number) =>
    (this.db.tables.runEvents.get(runId) ?? [])
      .filter((e) => kinds.includes(e.kind))
      .slice()
      .reverse()
      .slice(0, limit);
  events = async (runId: string, afterSeq = -1) =>
    (this.db.tables.runEvents.get(runId) ?? []).filter((e) => e.seq > afterSeq);
  stepEvents = async (runIds: readonly string[]) => {
    const tools: readonly string[] = RUN_STEP_TOOLS;
    const found = new Map<string, readonly RunEvent[]>();
    for (const runId of runIds) {
      const calls = new Set<string>();
      const events = (this.db.tables.runEvents.get(runId) ?? []).flatMap((e): RunEvent[] => {
        if (e.kind === 'tool_use' && tools.includes(e.payload.name)) {
          calls.add(e.payload.toolUseId);
          return [e];
        }
        if (e.kind !== 'tool_result' || !calls.has(e.payload.toolUseId)) return [];
        const usage = /<usage>[\s\S]*<\/usage>/.exec(e.payload.content)?.[0] ?? '';
        return [{ ...e, payload: { ...e.payload, content: usage } }];
      });
      if (events.length > 0) found.set(runId, events);
    }
    return found;
  };
  toolFailures = async (runIds: readonly string[]): Promise<readonly ToolFailure[]> => {
    const found: ToolFailure[] = [];
    for (const runId of runIds) {
      const events = this.db.tables.runEvents.get(runId) ?? [];
      const byTool = new Map<string, { errors: number; refusals: Record<string, number> }>();
      for (const use of events) {
        if (use.kind !== 'tool_use') continue;
        const result = events.find(
          (e) => e.kind === 'tool_result' && e.payload.toolUseId === use.payload.toolUseId,
        );
        if (result?.kind !== 'tool_result') continue;
        const content = result.payload.content;
        const reason =
          use.payload.name.startsWith(JARVIS_TOOL_PREFIX) && JARVIS_REFUSAL_OK.test(content)
            ? (JARVIS_REFUSAL_REASON.exec(content)?.[1] ?? null)
            : null;
        if (!result.payload.isError && reason === null) continue;
        const entry = byTool.get(use.payload.name) ?? { errors: 0, refusals: {} };
        if (result.payload.isError) entry.errors += 1;
        if (reason !== null) entry.refusals[reason] = (entry.refusals[reason] ?? 0) + 1;
        byTool.set(use.payload.name, entry);
      }
      for (const [tool, entry] of byTool) found.push({ runId, tool, ...entry });
    }
    return found;
  };
  appendEvent = async (runId: string, body: RunEventBody, at: string): Promise<RunEvent> => {
    const events = this.db.tables.runEvents.get(runId) ?? [];
    const stored: RunEvent = { ...body, seq: events.length, runId, at };
    this.db.tables.runEvents.set(runId, [...events, stored]);
    return stored;
  };
  dispatcherBusy = async (threadId: string) =>
    [...this.db.tables.runs.values()].some(
      (r) => r.role === 'dispatcher' && r.threadId === threadId && r.status === 'running',
    );
}

class InMemoryPermissionRepository implements PermissionRepository {
  constructor(private readonly db: InMemoryDatabase) {}
  get = async (id: string) => this.db.tables.permissions.get(id) ?? null;
  save = async (request: Parameters<PermissionRepository['save']>[0]) => {
    this.db.tables.permissions.set(request.id, request);
  };
  listPending = async () =>
    [...this.db.tables.permissions.values()]
      .filter((r) => r.status === 'pending')
      .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
  listByTask = async (taskId: string) =>
    [...this.db.tables.permissions.values()]
      .filter((r) => r.taskId === taskId)
      .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}

class InMemoryWatchRepository implements WatchRepository {
  constructor(private readonly db: InMemoryDatabase) {}
  get = async (taskId: string) => this.db.tables.watches.get(taskId) ?? null;
  save = async (watch: Parameters<WatchRepository['save']>[0]) => {
    this.db.tables.watches.set(watch.taskId, watch);
  };
  /** Oldest task first, like the Postgres repository. */
  listActive = async () =>
    [...this.db.tables.watches.values()]
      .flatMap((watch) => {
        const task = this.db.tables.tasks.get(watch.taskId);
        return task !== undefined && isActive(task) ? [{ watch, startedAt: task.startedAt }] : [];
      })
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      .map(({ watch }) => watch);
}

class InMemoryBudgetResetRepository implements BudgetResetRepository {
  constructor(private readonly db: InMemoryDatabase) {}
  append = async (at: string) => {
    this.db.tables.budgetResets.push(at);
  };
  latest = async () => this.db.tables.budgetResets.at(-1) ?? null;
}

class InMemoryProviderLimitsRepository implements ProviderLimitsRepository {
  constructor(private readonly db: InMemoryDatabase) {}

  save = async (provider: ProviderName, next: SubscriptionLimits) => {
    this.db.tables.providerLimits.set(`${provider}:${next.group ?? 'subscription'}`, next);
  };

  get = async (provider: ProviderName, group = 'subscription') =>
    this.db.tables.providerLimits.get(`${provider}:${group}`) ?? null;
}

class InMemoryReviewRepository implements ReviewRepository {
  constructor(private readonly db: InMemoryDatabase) {}

  addRound = async (round: ReviewRound) => {
    this.db.tables.reviewRounds.push(round);
  };
  listRounds = async (taskId: string) =>
    this.db.tables.reviewRounds.filter((r) => r.taskId === taskId);
  listFindings = async (taskId: string) =>
    this.db.tables.reviewFindings
      .filter((f) => f.taskId === taskId)
      .sort((a, b) => findingSeq(a.id) - findingSeq(b.id));
  saveFindings = async (findings: readonly ReviewFinding[]) => {
    const key = (f: ReviewFinding) => `${f.taskId} ${f.id}`;
    const all = new Map(this.db.tables.reviewFindings.map((f) => [key(f), f]));
    for (const finding of findings) all.set(key(finding), finding);
    this.db.tables.reviewFindings = [...all.values()];
  };
  recurring = async (taskId: string, limit: number) => {
    const repoKey = (id: string) => {
      const repo = this.db.tables.tasks.get(id)?.targetRepo;
      return repo === undefined || repo === null ? '' : JSON.stringify(repo);
    };
    const own = repoKey(taskId);
    const seen = new Map<string, { finding: ReviewFinding; tasks: Set<string> }>();
    for (const finding of this.db.tables.reviewFindings) {
      if (finding.taskId === taskId || repoKey(finding.taskId) !== own) continue;
      const key = `${finding.category} ${finding.file}`;
      const known = seen.get(key) ?? { finding, tasks: new Set<string>() };
      known.tasks.add(finding.taskId);
      seen.set(key, known);
    }
    return [...seen.values()]
      .map(({ finding: { category, file }, tasks }) => ({ category, file, tasks: tasks.size }))
      .sort(
        (a, b) =>
          b.tasks - a.tasks || a.category.localeCompare(b.category) || a.file.localeCompare(b.file),
      )
      .slice(0, limit);
  };
}

export function inMemoryRepositories(db: InMemoryDatabase): Repositories {
  return {
    threads: new InMemoryThreadRepository(db),
    messages: new InMemoryMessageRepository(db),
    tasks: new InMemoryTaskRepository(db),
    journal: new InMemoryJournalRepository(db),
    sessions: new InMemorySessionRepository(db),
    runs: new InMemoryRunRepository(db),
    reviews: new InMemoryReviewRepository(db),
    permissions: new InMemoryPermissionRepository(db),
    watches: new InMemoryWatchRepository(db),
    budgetResets: new InMemoryBudgetResetRepository(db),
    providerLimits: new InMemoryProviderLimitsRepository(db),
  };
}
