import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import {
  formatModelId,
  type RunDto,
  type RunStatus,
  type TaskDetailDto,
  type ThreadDetailDto,
} from '@jarvis/shared';
import { useTask } from '../../api/queries';
import { SidebarResizer } from '../../app/SidebarResizer';
import { Icon } from '../../components/Icon';
import { elapsedMs, formatDuration, formatUsd } from '../tasks/format';
import { artifactNamesOf } from '../tasks/ArtifactTabs';
import { segmentsOf, segmentStates } from './messages/statusModel';
import { RunSteps } from './RunSteps';
import styles from './TaskPanel.module.css';
import { useTaskPanel } from './useTaskPanel';
import {
  PANEL_WIDTH_DEFAULT,
  PANEL_WIDTH_MAX,
  PANEL_WIDTH_MIN,
  PANEL_WIDTH_STEP,
  clampPanelWidth,
  readPanelWidth,
  writePanelWidth,
} from './panelWidth';

const PANEL_PANE = {
  label: 'Resize task panel',
  side: 'start',
  min: PANEL_WIDTH_MIN,
  max: PANEL_WIDTH_MAX,
  initial: PANEL_WIDTH_DEFAULT,
  step: PANEL_WIDTH_STEP,
  clamp: clampPanelWidth,
} as const;

const SLOT_ID = 'task-panel-slot';
/** Matches the shell: below this width the panel is an overlay (GR-3). */
const OVERLAY_QUERY = '(max-width: 1099px)';

const isOverlay = () =>
  typeof window.matchMedia === 'function' && window.matchMedia(OVERLAY_QUERY).matches;

const RUN_STATE: Record<RunStatus, { glyph: string; label: string }> = {
  running: { glyph: '●', label: 'running' },
  completed: { glyph: '✓', label: 'completed' },
  failed: { glyph: '✕', label: 'failed' },
  stopped: { glyph: '■', label: 'stopped' },
  limit_reached: { glyph: '!', label: 'limit reached' },
  interrupted: { glyph: '○', label: 'interrupted' },
};

const STATE_TEXT = { done: 'done', current: 'in progress', pending: 'not started' } as const;
const STATE_GLYPH = { done: '✓', current: '●', pending: '○' } as const;

const startFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });

/**
 * GR-2, GR-13: the task's facts beside the conversation. It renders into the shell's
 * `#task-panel-slot` only while the owner has it open, so a hidden panel leaves the slot empty.
 */
/** ADR-0036: `bitbucket:workspace/repo` lives on Bitbucket, a bare `owner/name` on GitHub. */
function repoUrl(repo: string): string {
  return repo.startsWith('bitbucket:')
    ? `https://bitbucket.org/${repo.slice('bitbucket:'.length)}`
    : `https://github.com/${repo}`;
}

export function TaskPanel({ thread }: { thread: ThreadDetailDto }) {
  const [open, setOpen] = useTaskPanel();
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => setSlot(document.getElementById(SLOT_ID)), []);

  const visible = open && thread.taskId !== null;
  const close = useCallback(() => {
    setOpen(false);
    document.querySelector<HTMLElement>(`[aria-controls="${SLOT_ID}"]`)?.focus();
  }, [setOpen]);

  // When the owner opens the overlay it covers the toggle, so focus moves into it (GR-3). Nothing
  // moves on first render (already open from storage) or in column mode.
  const wasVisible = useRef(visible);
  useEffect(() => {
    if (visible && !wasVisible.current && isOverlay()) {
      slot?.querySelector<HTMLElement>('button[aria-label="Close task panel"]')?.focus();
    }
    wasVisible.current = visible;
  }, [visible, slot]);

  // Escape closes the overlay and hands focus back to the toggle (GR-3).
  useEffect(() => {
    if (!visible) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !isOverlay()) return;
      if (event.target instanceof Element && event.target.closest('dialog, [role="dialog"]'))
        return;
      close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [visible, close]);

  // The owner drags the panel's left edge; the width sits on the slot, kept between visits.
  const [width, setWidth] = useState(readPanelWidth);
  const preview = useCallback(
    (next: number) => slot?.style.setProperty('--panel-width', `${next}px`),
    [slot],
  );
  const commit = useCallback(
    (next: number) => {
      preview(next);
      setWidth(next);
      writePanelWidth(next);
    },
    [preview],
  );
  useLayoutEffect(() => {
    if (!slot) return;
    if (visible) slot.style.setProperty('--panel-width', `${width}px`);
    else slot.style.removeProperty('--panel-width');
  }, [slot, visible, width]);

  if (!visible || !slot || thread.taskId === null) return null;
  return createPortal(
    <>
      <SidebarResizer
        width={width}
        disabled={false}
        onPreview={preview}
        onCommit={commit}
        pane={PANEL_PANE}
      />
      <PanelBody thread={thread} taskId={thread.taskId} onClose={close} />
    </>,
    slot,
  );
}

function PanelBody({
  thread,
  taskId,
  onClose,
}: {
  thread: ThreadDetailDto;
  taskId: string;
  onClose: () => void;
}) {
  const task = useTask(taskId);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className={styles.panel}>
      <h2 className={styles.srOnly}>Task panel</h2>
      <button
        type="button"
        className={styles.close}
        aria-label="Close task panel"
        title="Close task panel"
        onClick={onClose}
      >
        <Icon name="close" size="sm" />
      </button>
      <div className={styles.scroll}>
        <Facts thread={thread} />
        {task.isPending ? <p className={styles.note}>Loading task…</p> : null}
        {task.isError ? (
          <p className={styles.note} role="alert">
            Could not load the task. Reload the page to retry.
          </p>
        ) : null}
        {task.data ? (
          <>
            {thread.waitingForOwner ? <Stages task={task.data} /> : <Artifacts task={task.data} />}
            <Runs task={task.data} now={now} />
            <Limits task={task.data} />
          </>
        ) : null}
      </div>
    </div>
  );
}

function Facts({ thread }: { thread: ThreadDetailDto }) {
  return (
    <section className={styles.card} aria-labelledby="tp-facts">
      <h3 id="tp-facts" className={styles.title}>
        Facts
      </h3>
      <dl className={styles.facts}>
        <dt>Repo</dt>
        <dd>
          {thread.repo ? (
            <a href={repoUrl(thread.repo)} target="_blank" rel="noreferrer">
              {thread.repo}
            </a>
          ) : (
            <span className={styles.muted}>No repo</span>
          )}
        </dd>
        {thread.kind === 'research' ? (
          <>
            <dt>Kind</dt>
            <dd>Research</dd>
          </>
        ) : (
          <>
            <dt>Branch</dt>
            <dd>
              {thread.branch ? (
                <code className={styles.mono} title={thread.branch}>
                  {thread.branch}
                </code>
              ) : (
                <span className={styles.muted}>—</span>
              )}
            </dd>
            <dt>PR</dt>
            <dd>
              {thread.prNumber !== null && thread.prUrl ? (
                <a href={thread.prUrl} target="_blank" rel="noreferrer">
                  PR #{thread.prNumber} ↗
                </a>
              ) : (
                <span className={styles.muted}>PR — opens after review</span>
              )}
            </dd>
          </>
        )}
      </dl>
    </section>
  );
}

function Stages({ task }: { task: TaskDetailDto }) {
  const states = segmentStates(task.stage, task.kind);
  return (
    <section className={styles.card} aria-labelledby="tp-stages">
      <h3 id="tp-stages" className={styles.title}>
        Stages
      </h3>
      <ol className={styles.list}>
        {segmentsOf(task.kind).map((label, index) => {
          const state = states[index] ?? 'pending';
          return (
            <li
              key={label}
              className={`${styles.row} ${styles[state]}`}
              aria-current={state === 'current' ? 'step' : undefined}
            >
              <span aria-hidden="true" className={styles.glyph}>
                {STATE_GLYPH[state]}
              </span>
              <span className={styles.grow}>{label}</span>
              <span className={state === 'pending' ? styles.srOnly : styles.muted}>
                {state === 'pending' ? ` (${STATE_TEXT[state]})` : STATE_TEXT[state]}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function Artifacts({ task }: { task: TaskDetailDto }) {
  const shown = artifactNamesOf(task.kind);
  const artifacts = task.artifacts.filter((artifact) => shown.includes(artifact.name));
  const href = (name: string) =>
    `/tasks/${encodeURIComponent(task.id)}?artifact=${encodeURIComponent(name)}`;
  return (
    <section className={styles.card} aria-labelledby="tp-artifacts">
      <h3 id="tp-artifacts" className={styles.title}>
        Artifacts
      </h3>
      {artifacts.length === 0 ? (
        <p className={styles.note}>No artifacts yet.</p>
      ) : (
        <ul className={styles.chips}>
          {artifacts.map((artifact) => (
            <li key={artifact.name}>
              {artifact.exists ? (
                <Link className={styles.chip} to={href(artifact.name)}>
                  {artifact.name}
                  <span className={styles.srOnly}> ready</span>
                </Link>
              ) : (
                <span
                  className={`${styles.chip} ${styles.chipOff}`}
                  title={`${artifact.name}: not yet`}
                >
                  {artifact.name}
                  <span className={styles.srOnly}> not yet</span>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Runs({ task, now }: { task: TaskDetailDto; now: Date }) {
  const runs = [...task.runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const total = task.runs.reduce((sum, run) => sum + run.costUsd, 0);
  return (
    <section className={styles.card} aria-labelledby="tp-runs">
      <div className={styles.titleRow}>
        <h3 id="tp-runs" className={styles.title}>
          Runs
        </h3>
        <Link className={styles.viewAll} to={`/tasks/${encodeURIComponent(task.id)}#task-runs`}>
          View all
        </Link>
      </div>
      {runs.length === 0 ? (
        <p className={styles.note}>No runs yet.</p>
      ) : (
        <ul className={styles.list}>
          {runs.map((run) => (
            <RunRow key={run.id} run={run} now={now} />
          ))}
        </ul>
      )}
      <p className={styles.total}>
        <span>Total (notional)</span>
        <span className={styles.mono}>{formatUsd(total)}</span>
      </p>
    </section>
  );
}

/** The version label of the model that did most of the run's work (by cost, then tokens), if recorded. */
function runModelLabel(run: RunDto): string | null {
  const entries = Object.entries(run.modelUsage);
  const weight = (usage: (typeof entries)[number][1]) =>
    usage.costUsd * 1e6 + usage.input + usage.output;
  const [main] = entries.sort((a, b) => weight(b[1]) - weight(a[1]));
  return main === undefined ? null : formatModelId(main[0]);
}

function RunRow({ run, now }: { run: RunDto; now: Date }) {
  const state = RUN_STATE[run.status];
  const model = runModelLabel(run);
  const to = `/sessions/${encodeURIComponent(run.sessionId)}?run=${encodeURIComponent(run.id)}`;
  return (
    <li>
      <Link className={`${styles.row} ${styles.runLink}`} to={to}>
        <span aria-hidden="true" className={`${styles.glyph} ${styles[`run_${run.status}`]}`}>
          {state.glyph}
        </span>
        <span className={styles.grow}>
          {run.role}{' '}
          <span className={styles.muted}>
            · {state.label}
            {model ? ` · ${model}` : ''}
          </span>
        </span>
        <span className={styles.mono}>
          {formatDuration(elapsedMs(run.startedAt, run.endedAt, now))}
        </span>
      </Link>
      <RunSteps
        steps={run.steps ?? []}
        now={now}
        hrefOf={(step) => `${to}&step=${encodeURIComponent(step.toolUseId)}`}
      />
    </li>
  );
}

function Limits({ task }: { task: TaskDetailDto }) {
  const latest = [...task.runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  const started = new Date(task.startedAt);
  const { checks, ciFixes, reviews } = task.counters;
  return (
    <section className={styles.card} aria-labelledby="tp-limits">
      <h3 id="tp-limits" className={styles.title}>
        Limits
      </h3>
      <dl className={styles.facts}>
        {task.kind === 'research' ? null : (
          <>
            <dt>Checks</dt>
            <dd className={styles.mono}>
              {checks.used}/{checks.max}
            </dd>
            <dt>CI fixes</dt>
            <dd className={styles.mono}>
              {ciFixes.used}/{ciFixes.max}
            </dd>
            <dt>Reviews</dt>
            <dd className={styles.mono}>
              {reviews.used}/{reviews.max}
            </dd>
          </>
        )}
        <dt>Turns</dt>
        <dd className={styles.mono}>
          {latest ? `${latest.turns}/${latest.maxTurns} (latest run)` : '—'}
        </dd>
        <dt>Started</dt>
        <dd>
          {Number.isNaN(started.getTime()) ? (
            task.startedAt
          ) : (
            <time dateTime={started.toISOString()}>{startFormat.format(started)}</time>
          )}
        </dd>
      </dl>
    </section>
  );
}
