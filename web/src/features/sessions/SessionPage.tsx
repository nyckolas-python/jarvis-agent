import { Link, useParams, useSearchParams } from 'react-router';
import {
  deriveRunSteps,
  type RunDto,
  type RunEvent,
  type SessionDto,
  type SessionStatus,
} from '@jarvis/shared';
import { useModelLabel, useRunEvents, useSession } from '../../api/queries';
import { EmptyState } from '../../components/EmptyState';
import { ErrorBlock } from '../../components/ErrorBlock';
import { Loading } from '../../components/Loading';
import { RelativeTime } from '../../components/RelativeTime';
import { ControlPanel } from './ControlPanel';
import { formatDuration } from './EventRow';
import { EventStream } from './EventStream';
import styles from './SessionPage.module.css';

const STATUS_LABEL: Record<SessionStatus, string> = {
  running: '● Running',
  idle: '○ Idle',
  waiting_for_permission: '⏸ Waiting for permission',
  stopped: '■ Stopped',
  error: '✕ Error',
};

const usd = (value: number) => `notional $${value.toFixed(2)}`;
const num = (value: number) => value.toLocaleString('en');

export function SessionPage() {
  const { sessionId } = useParams();
  const session = useSession(sessionId);
  if (session.isPending) return <Loading label="Loading session…" />;
  if (session.isError) {
    return (
      <ErrorBlock
        error={session.error}
        title="Could not load the session"
        onRetry={() => void session.refetch()}
      />
    );
  }
  return <SessionView session={session.data} />;
}

function pickRun(runs: RunDto[], wanted: string | null): RunDto | undefined {
  return (
    runs.find((run) => run.id === wanted) ??
    runs.find((run) => run.status === 'running') ??
    runs.at(-1)
  );
}

/**
 * The way back, the same whatever screen or address opened the console: the task's list of runs, this
 * run's whole log, and the subagent or skill the log was opened at.
 */
function Breadcrumb({
  session,
  run,
  step,
  events,
}: {
  session: SessionDto;
  run: RunDto | undefined;
  step: string | null;
  events: readonly RunEvent[];
}) {
  const task = session.taskId === null ? null : `/tasks/${encodeURIComponent(session.taskId)}`;
  const runLabel =
    run === undefined ? null : `Run ${session.runs.findIndex((item) => item.id === run.id) + 1}`;
  const stepName =
    step === null
      ? null
      : (deriveRunSteps(events, true)
          .flatMap((root) => [root, ...root.children])
          .find((item) => item.toolUseId === step)?.name ?? 'Subagent');
  return (
    <nav aria-label="Breadcrumb">
      <ol className={styles.crumbs}>
        {task === null ? (
          <li>
            <Link to={`/chat/${encodeURIComponent(session.threadId)}`}>← Chat</Link>
          </li>
        ) : (
          <>
            <li>
              <Link to={task}>{session.taskId}</Link>
            </li>
            <li>
              <Link to={`${task}#task-runs`}>All runs</Link>
            </li>
          </>
        )}
        {run === undefined ? null : (
          <li>
            {stepName === null ? (
              <span aria-current="page">{runLabel}</span>
            ) : (
              <Link to={{ search: `?run=${encodeURIComponent(run.id)}` }}>{runLabel}</Link>
            )}
          </li>
        )}
        {stepName === null ? null : (
          <li>
            <span aria-current="page">{stepName}</span>
          </li>
        )}
      </ol>
    </nav>
  );
}

function SessionView({ session }: { session: SessionDto }) {
  const [params, setParams] = useSearchParams();
  const modelLabel = useModelLabel();
  const run = pickRun(session.runs, params.get('run'));
  const events = useRunEvents(run?.id);
  const active = run?.status === 'running';

  return (
    <div className={styles.page}>
      <Breadcrumb
        session={session}
        run={run}
        step={params.get('step')}
        events={events.data ?? []}
      />
      <header className={styles.header}>
        <h1 className={styles.title}>Session · {session.role}</h1>
        <dl className={styles.facts}>
          <div>
            <dt>Status</dt>
            <dd>{STATUS_LABEL[session.status]}</dd>
          </div>
          <div>
            <dt>Thread</dt>
            <dd>
              <Link to={`/chat/${encodeURIComponent(session.threadId)}`}>Open thread →</Link>
            </dd>
          </div>
          <div>
            <dt>Model</dt>
            <dd title={session.model}>{modelLabel(session.model)}</dd>
          </div>
          <div>
            <dt>Provider</dt>
            <dd>{session.provider}</dd>
          </div>
          <div>
            <dt>CLI session</dt>
            <dd className={styles.mono}>{session.providerSessionId ?? '—'}</dd>
          </div>
          <div>
            <dt>Runs</dt>
            <dd>{session.runs.length}</dd>
          </div>
          {run ? (
            <div>
              <dt>
                <label htmlFor="session-run">Run</label>
              </dt>
              <dd>
                <select
                  id="session-run"
                  className={styles.runSelect}
                  value={run.id}
                  onChange={(event) => setParams({ run: event.target.value }, { replace: true })}
                >
                  {session.runs.map((item, index) => (
                    <option key={item.id} value={item.id}>
                      Run {index + 1} · {item.status}
                      {item.stage ? ` · ${item.stage}` : ''}
                    </option>
                  ))}
                </select>
              </dd>
            </div>
          ) : null}
        </dl>
      </header>

      {session.status === 'stopped' ? (
        <p role="status" className={styles.notice}>
          ■ This session was stopped.
        </p>
      ) : null}

      {run === undefined ? (
        <EmptyState
          title="No runs yet"
          description="Events appear here as soon as this session starts a run."
        />
      ) : (
        <>
          <RunNotices run={run} session={session} />
          <RunSummary run={run} />
          {events.isPending ? (
            <Loading label="Loading events…" />
          ) : events.isError ? (
            <ErrorBlock
              error={events.error}
              title="Could not load events"
              onRetry={() => void events.refetch()}
            />
          ) : (
            <EventStream
              events={events.data}
              runId={run.id}
              live={active}
              focus={params.get('step')}
            />
          )}
        </>
      )}
      <ControlPanel session={session} activeRunId={active && run ? run.id : null} />
    </div>
  );
}

function RunNotices({ run, session }: { run: RunDto; session: SessionDto }) {
  const failedStatuses = ['failed', 'limit_reached', 'interrupted'];
  return (
    <>
      {failedStatuses.includes(run.status) ? (
        <div role="alert" className={styles.failure}>
          <strong>
            {run.status === 'limit_reached'
              ? `✕ Run stopped at max turns (${run.maxTurns})`
              : run.status === 'interrupted'
                ? '✕ Run was interrupted'
                : '✕ Run failed'}
          </strong>
          {run.error ? <p>{run.error}</p> : null}
          {run.exitCode !== null ? <p>Exit code {run.exitCode}</p> : null}
        </div>
      ) : null}
      {run.status === 'running' && session.stalled ? (
        <p role="status" className={styles.warning}>
          ⚠ No events for a while: the process may be stalled.
        </p>
      ) : null}
    </>
  );
}

function RunSummary({ run }: { run: RunDto }) {
  const ended = run.endedAt ? Date.parse(run.endedAt) - Date.parse(run.startedAt) : null;
  return (
    <section aria-label="Run summary" className={styles.summary}>
      <dl className={styles.metrics}>
        <div>
          <dt>Input tokens</dt>
          <dd>{num(run.usage.input)}</dd>
        </div>
        <div>
          <dt>Output tokens</dt>
          <dd>{num(run.usage.output)}</dd>
        </div>
        <div>
          <dt>Cache read</dt>
          <dd>{num(run.usage.cacheRead)}</dd>
        </div>
        <div>
          <dt>Cache write</dt>
          <dd>{num(run.usage.cacheWrite)}</dd>
        </div>
        <div>
          <dt>Cost</dt>
          <dd>{usd(run.costUsd)}</dd>
        </div>
        <div>
          <dt>Duration</dt>
          <dd>
            {ended !== null && Number.isFinite(ended) ? (
              formatDuration(Math.max(0, ended))
            ) : (
              <>
                running since <RelativeTime at={run.startedAt} />
              </>
            )}
          </dd>
        </div>
        <div>
          <dt>Turns</dt>
          <dd>
            {run.turns} / {run.maxTurns}
          </dd>
        </div>
      </dl>
    </section>
  );
}
