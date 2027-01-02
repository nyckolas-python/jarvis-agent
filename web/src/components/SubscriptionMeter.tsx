import type { LimitWindowDto, ProviderLimitsDto, SubscriptionPlan, UsageDto } from '@jarvis/shared';
import { Link } from 'react-router';
import { formatTokenCount } from '../features/tasks/format';
import styles from './SubscriptionMeter.module.css';

const WARNING = 0.8;
const dateFormat = new Intl.DateTimeFormat('en', {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

type Level = 'ok' | 'warning' | 'full';
type WindowName = LimitWindowDto['window'];

const PLAN_NAMES: Record<SubscriptionPlan, string> = { pro: 'Pro', max: 'Max', ultra: 'Ultra' };
/**
 * Which windows each Claude plan has, from Anthropic's help center (support.claude.com articles
 * 8325606, 11049741, 17728952): Pro and Max have a five-hour and a weekly limit; verified Ultra only
 * a weekly one.
 */
const PLAN_WINDOWS: Record<SubscriptionPlan, readonly WindowName[]> = {
  pro: ['five_hour', 'seven_day'],
  max: ['five_hour', 'seven_day'],
  ultra: ['seven_day'],
};
const WINDOW_NAMES: Record<WindowName, { label: string; name: string }> = {
  five_hour: { label: '5h', name: '5-hour' },
  seven_day: { label: 'Week', name: 'Weekly' },
  thirty_day: { label: '30 days', name: '30-day' },
};

const quotaName = ({ provider, group }: ProviderLimitsDto): string => {
  if (provider === 'claude') return 'Claude';
  if (provider === 'codex') return 'Codex';
  return group === 'gemini' ? 'Agy · Gemini' : 'Agy · Claude & GPT';
};

const levelOf = (ratio: number): Level =>
  ratio >= 1 ? 'full' : ratio >= WARNING ? 'warning' : 'ok';

/** A report that has reset since, or whose last read failed, says nothing about now. */
const isKnown = (
  window: LimitWindowDto,
  state: ProviderLimitsDto['state'],
  now: Date,
): window is LimitWindowDto & { utilization: number; resetsAt: string } =>
  state === 'ok' &&
  window.utilization !== null &&
  window.resetsAt !== null &&
  new Date(window.resetsAt).getTime() > now.getTime();

interface RowProps {
  quota: string;
  window: LimitWindowDto;
  state: ProviderLimitsDto['state'];
  now: Date;
}

function WindowRow({ quota, window, state, now }: RowProps) {
  const { label, name } = WINDOW_NAMES[window.window];
  if (!isKnown(window, state, now)) {
    return (
      <span className={styles.row}>
        <span className={styles.text}>
          <span className={styles.muted}>{label} unknown</span>
        </span>
      </span>
    );
  }
  const ratio = Math.max(0, window.utilization);
  const percent = Math.min(100, Math.round(ratio * 100));
  const level = levelOf(ratio);
  return (
    <span className={styles.row}>
      <span className={styles.text}>
        <span className={level === 'ok' ? undefined : styles[level]}>
          {label} {percent}%
        </span>
        <span className={styles.muted}>resets {dateFormat.format(new Date(window.resetsAt))}</span>
      </span>
      <span
        role="progressbar"
        aria-label={`${quota} ${name} limit used`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className={styles.track}
      >
        <span className={`${styles.fill} ${styles[level]}`} style={{ width: `${percent}%` }} />
      </span>
    </span>
  );
}

function Quota({
  limits,
  plan,
  now,
}: {
  limits: ProviderLimitsDto;
  plan: SubscriptionPlan | null;
  now: Date;
}) {
  const claudePlan = limits.provider === 'claude' ? plan : null;
  const title = claudePlan ? `Claude · ${PLAN_NAMES[claudePlan]}` : quotaName(limits);
  // A known Claude plan shows its own windows, and any other only while its report is current.
  const windows = limits.windows.filter(
    (window) =>
      claudePlan === null ||
      PLAN_WINDOWS[claudePlan].includes(window.window) ||
      isKnown(window, limits.state, now),
  );
  const unknown = windows.some((window) => !isKnown(window, limits.state, now));
  return (
    <span className={styles.quota} role="group" aria-label={`${quotaName(limits)} limits`}>
      <span className={styles.title}>{title}</span>
      {limits.state === 'unavailable' ? (
        <span className={styles.note}>{limits.reason}</span>
      ) : (
        <>
          {windows.map((window) => (
            <WindowRow
              key={window.window}
              quota={quotaName(limits)}
              window={window}
              state={limits.state}
              now={now}
            />
          ))}
          {unknown ? (
            <span className={styles.note}>
              {limits.state === 'failed' ? `${limits.reason}. ` : ''}
              Last seen{' '}
              {limits.observedAt === null
                ? 'never'
                : dateFormat.format(new Date(limits.observedAt))}
            </span>
          ) : null}
        </>
      )}
    </span>
  );
}

interface Props {
  limits: readonly ProviderLimitsDto[];
  /** Null when the engine cannot tell the Claude plan. */
  plan?: SubscriptionPlan | null;
  usage: UsageDto;
  /** Test seam; defaults to the current time. */
  now?: Date;
}

/** The limits of every provider's subscription, with Jarvis's daily budget as a muted line. */
export function SubscriptionMeter({ limits, plan = null, usage, now = new Date() }: Props) {
  return (
    <Link to="/usage" className={styles.meter}>
      {limits.map((quota) => (
        <Quota key={`${quota.provider}:${quota.group}`} limits={quota} plan={plan} now={now} />
      ))}
      <span className={styles.daily}>
        Jarvis today {formatTokenCount(usage.todayTokens)} / {formatTokenCount(usage.budgetTokens)}
      </span>
    </Link>
  );
}
