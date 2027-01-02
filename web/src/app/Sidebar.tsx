import { Link, NavLink, useMatch } from 'react-router';
import type { UsageDto } from '@jarvis/shared';
import { useOverview, useThreads } from '../api/queries';
import { Icon, type IconName } from '../components/Icon';
import { SubscriptionMeter } from '../components/SubscriptionMeter';
import { usageLevel } from '../components/UsageMeter';
import { usePersistentFlag } from '../components/usePersistentFlag';
import { formatTokenCount } from '../features/tasks/format';
import { ThreadList } from '../features/chat/ThreadList';
import { ConnectionIndicator } from './ConnectionIndicator';
import { currentDeploymentLabel } from './deployment-label';
import { SidebarResizer } from './SidebarResizer';
import { useTheme } from './useTheme';
import styles from './Sidebar.module.css';

/** localStorage key for the collapsed sidebar. */
export const SIDEBAR_COLLAPSED_KEY = 'jarvis.sidebar.collapsed';

interface NavItem {
  to: string;
  label: string;
  icon: IconName;
}

const NAV: readonly NavItem[] = [
  { to: '/overview', label: 'Overview', icon: 'overview' },
  { to: '/tasks', label: 'Tasks', icon: 'tasks' },
  { to: '/usage', label: 'Usage', icon: 'usage' },
  { to: '/connections', label: 'Connections', icon: 'connections' },
  { to: '/capabilities', label: 'Capabilities', icon: 'capabilities' },
  { to: '/config', label: 'Config', icon: 'config' },
];

interface SidebarProps {
  /** The committed width in px (GR-20). */
  width: number;
  onWidthPreview: (width: number) => void;
  onWidthCommit: (width: number) => void;
  /** MB-2: rendered inside the phone drawer: no collapse toggle, no resizer, a close button, never collapsed. */
  phone?: boolean;
  onClose?: () => void;
}

/** The sidebar on every route (GR-4..7): brand row, thread list, then usage, admin links and engine state. */
export function Sidebar({
  width,
  onWidthPreview,
  onWidthCommit,
  phone = false,
  onClose,
}: SidebarProps) {
  const threads = useThreads();
  const overview = useOverview();
  const { theme, toggleTheme } = useTheme();
  const [storedCollapsed, setCollapsed] = usePersistentFlag(SIDEBAR_COLLAPSED_KEY, false);
  const collapsed = storedCollapsed && !phone;
  const open = useMatch('/chat/:threadId');
  const deployment = currentDeploymentLabel();
  const dark = theme === 'dark';
  const [badgeHead = deployment.text, ...badgeTail] = deployment.text.split(' · ');
  const badgeRest = badgeTail.join(' · ');

  return (
    <aside
      className={styles.sidebar}
      data-collapsed={collapsed || undefined}
      data-phone={phone || undefined}
      aria-label="Sidebar"
    >
      <div className={styles.brand}>
        {phone ? (
          <button
            type="button"
            className={styles.iconButton}
            aria-label="Close menu"
            title="Close menu"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        ) : (
          <button
            type="button"
            className={styles.iconButton}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!collapsed}
            onClick={() => setCollapsed(!collapsed)}
          >
            <Icon name="sidebar" />
          </button>
        )}
        <span className={styles.product}>Jarvis</span>
        <span className={styles.deployment} title={deployment.title}>
          {badgeHead}
          {badgeRest ? <span className="visually-hidden"> · {badgeRest}</span> : null}
        </span>
        <button
          type="button"
          className={`${styles.iconButton} ${styles.theme}`}
          aria-label="Dark theme"
          aria-pressed={dark}
          title={dark ? 'Switch to the light theme' : 'Switch to the dark theme'}
          onClick={toggleTheme}
        >
          <Icon name={dark ? 'moon' : 'sun'} />
        </button>
      </div>
      <div className={styles.body} hidden={collapsed}>
        <ThreadList
          threads={threads.data}
          loading={threads.isPending}
          error={threads.error}
          onRetry={() => void threads.refetch()}
          selectedId={open?.params.threadId}
        />
      </div>
      <footer className={styles.footer}>
        {overview.data && !collapsed ? (
          overview.data.limits ? (
            <SubscriptionMeter
              limits={overview.data.limits}
              plan={overview.data.plan ?? null}
              usage={overview.data.usage}
            />
          ) : (
            <UsageLink usage={overview.data.usage} />
          )
        ) : null}
        <div className={styles.footerRow}>
          <nav className={styles.nav} aria-label="Main">
            {NAV.map(({ to, label, icon }) => (
              <NavLink key={to} to={to} className={styles.navLink} aria-label={label} title={label}>
                <Icon name={icon} />
              </NavLink>
            ))}
          </nav>
          <ConnectionIndicator compact={collapsed} />
        </div>
      </footer>
      {phone ? null : (
        <SidebarResizer
          width={width}
          disabled={collapsed}
          onPreview={onWidthPreview}
          onCommit={onWidthCommit}
        />
      )}
    </aside>
  );
}

function UsageLink({ usage }: { usage: UsageDto }) {
  const level = usageLevel(usage);
  const percent = Math.min(100, Math.round((usage.todayTokens / usage.budgetTokens) * 100));
  const state =
    level === 'paused' ? 'Paused' : level === 'warning' ? `Near limit (${percent}%)` : null;
  return (
    <Link to="/usage" className={styles.usage} title="Cache reads count at a tenth">
      <span className={styles.usageText}>
        <span className={styles.usageLabel}>
          {formatTokenCount(usage.todayTokens)} / {formatTokenCount(usage.budgetTokens)} tokens
          today
        </span>
        {state ? <strong className={styles[level]}>{state}</strong> : null}
      </span>
      <span
        role="progressbar"
        aria-label="Daily budget used"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className={styles.track}
      >
        <span className={`${styles.fill} ${styles[level]}`} style={{ width: `${percent}%` }} />
      </span>
    </Link>
  );
}
