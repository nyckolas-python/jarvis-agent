import {
  TASK_MODELS,
  type ProviderName,
  type TaskModel,
  type ThreadDetailDto,
  type ExecutorDto,
} from '@jarvis/shared';
import {
  useCanMutate,
  useConfig,
  useModelLabel,
  useProviders,
  useSetTaskModel,
} from '../../api/queries';
import { Icon } from '../../components/Icon';
import { isTerminalStage } from './threadFilters';
import styles from './TaskControls.module.css';

/** A mark in the thread header while the task is held (DSP-11). */
export function HoldMark({ thread }: { thread: ThreadDetailDto }) {
  if (thread.taskId === null || !thread.held || isTerminalStage(thread.stage)) return null;
  return (
    <span className={styles.held} title="No worker run starts until you resume the task">
      ⏸ On hold
    </span>
  );
}

/**
 * The thread task's model, switchable from the composer. A new model applies from the task's next
 * worker run; once the task is over the selector only shows what it ran on.
 */
export function ModelSelect({ thread }: { thread: ThreadDetailDto }) {
  const canMutate = useCanMutate();
  const setModel = useSetTaskModel();
  const config = useConfig();
  const label = useModelLabel();
  const { taskId } = thread;
  // The list holds claude models: a task of another executor has nothing to pick from it.
  if (taskId === null || (thread.taskProvider ?? thread.provider) !== 'claude') return null;
  const over = isTerminalStage(thread.stage);
  // A task with no model of its own runs on the configured default; name it rather than leave a blank.
  const fallback = config.data?.valid ? config.data.config.models.worker : null;

  return (
    <span className={styles.modelWrap}>
      <select
        className={styles.model}
        aria-label="Model"
        title={
          over
            ? "The model the task's worker ran on"
            : "The model the task's worker runs on, from its next run"
        }
        value={thread.model ?? ''}
        disabled={over || !canMutate || setModel.isPending}
        onChange={(event) => setModel.mutate({ taskId, model: event.target.value as TaskModel })}
      >
        {thread.model === null ? (
          <option value="">{fallback ? `${label(fallback)} (default)` : 'Default model'}</option>
        ) : null}
        {TASK_MODELS.map((model) => (
          <option key={model} value={model}>
            {label(model)}
          </option>
        ))}
      </select>
      <Icon name="chevronDown" size="sm" className={styles.modelChevron} />
    </span>
  );
}

/** The name, plus why it cannot be picked or until when its limit is used up. */
function executorOptionText({ label, unavailable, limitedUntil }: ExecutorDto): string {
  if (unavailable !== undefined) return `${label} — ${unavailable}`;
  if (limitedUntil === undefined) return label;
  const until = new Date(limitedUntil).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  return `${label} — limit until ${until}`;
}

/**
 * Who executes the thread's next task, chosen in the composer before the task exists. While a task
 * is active the selector is `locked` and only shows its executor.
 */
export function ExecutorSelect({
  value,
  locked = false,
  onChange,
}: {
  /** Null means no choice: the default executor. */
  value: ProviderName | null;
  locked?: boolean;
  onChange?: (provider: ProviderName) => void;
}) {
  const canMutate = useCanMutate();
  const providers = useProviders();
  const executors = providers.data?.executors;
  if (executors === undefined) return null;
  const selected = value ?? executors.find((executor) => executor.isDefault)?.name ?? '';

  return (
    <span className={styles.modelWrap}>
      <select
        className={styles.model}
        aria-label="Executor"
        title={locked ? "The task's executor" : 'Who executes the next task'}
        value={selected}
        disabled={locked || !canMutate}
        onChange={(event) => onChange?.(event.target.value as ProviderName)}
      >
        {/* A stored executor that is no longer offered still has a name to show. */}
        {value !== null && !executors.some((executor) => executor.name === value) ? (
          <option value={value}>{value}</option>
        ) : null}
        {executors.map((executor) => (
          <option
            key={executor.name}
            value={executor.name}
            disabled={executor.unavailable !== undefined}
          >
            {executorOptionText(executor)}
          </option>
        ))}
      </select>
      <Icon name="chevronDown" size="sm" className={styles.modelChevron} />
    </span>
  );
}
