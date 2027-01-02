import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCanMutate } from '../api/queries';
import { stubFetch } from '../test/fakeFetch';
import { FakeEventSource } from '../test/FakeEventSource';
import { overview, thread, usage } from '../test/fixtures';
import { renderApp, renderWithProviders } from '../test/renderWithProviders';
import { SIDEBAR_COLLAPSED_KEY } from './Sidebar';

// The fixtures' threads are from 2026-10-26: keep "now" there, or a quiet chat without a task is Settled (GR-5).
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-26T12:00:00.000Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

const connections = { billingEnvDetected: false, claudeSubscription: true, connections: [] };

function routes(patch: Record<string, unknown> = {}) {
  return stubFetch({
    'GET /api/overview': overview(),
    'GET /api/threads': [],
    'GET /api/connections': connections,
    ...patch,
  });
}

describe('Shell', () => {
  beforeEach(() => window.localStorage.clear());

  it('redirects / to /chat and shows the product, local marker and sidebar navigation', async () => {
    routes();
    renderApp();
    expect(
      await screen.findByRole('heading', { name: 'Опишіть задачу або поставте питання' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Jarvis')).toBeInTheDocument();
    expect(screen.getByTitle(/loopback only/)).toHaveTextContent('LOCAL · NO AUTH');
    const nav = screen.getByRole('navigation', { name: 'Main' });
    for (const name of ['Overview', 'Tasks', 'Usage', 'Connections', 'Capabilities', 'Config']) {
      expect(within(nav).getByRole('link', { name })).toBeInTheDocument();
    }
  });

  it('keeps the sidebar on every route, with the thread list', async () => {
    routes({ 'GET /api/threads': [thread({ id: 'x', title: 'Visible everywhere' })] });
    renderApp({ route: '/config' });
    expect(await screen.findByText('Visible everywhere')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'New thread' })).toBeInTheDocument();
  });

  it('names every navigation icon and marks the current one', async () => {
    routes();
    renderApp({ route: '/tasks' });
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    const links = within(nav).getAllByRole('link');
    expect(links).toHaveLength(6);
    for (const link of links) {
      expect(link.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    }
    expect(within(nav).getByRole('link', { name: 'Tasks' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('navigates between screens', async () => {
    routes();
    renderApp({ route: '/chat' });
    await userEvent.click(await screen.findByRole('link', { name: 'Tasks' }));
    expect(await screen.findByRole('heading', { name: 'Tasks' })).toBeInTheDocument();
  });

  it('renders Not found for an unknown path', async () => {
    routes();
    renderApp({ route: '/nope' });
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });

  it("shows today's usage with a bar, linking to /usage", async () => {
    routes();
    renderApp({ route: '/tasks' });
    const usage = await screen.findByRole('link', { name: /3\.2M \/ 20M tokens today/ });
    expect(usage).toHaveAttribute('href', '/usage');
    expect(within(usage).getByRole('progressbar', { name: 'Daily budget used' })).toHaveAttribute(
      'aria-valuenow',
      '16',
    );
  });

  it("shows the subscription's limits first once a run has reported them", async () => {
    routes({
      'GET /api/overview': overview({
        limits: [
          {
            provider: 'claude',
            group: 'subscription',
            state: 'ok',
            reason: null,
            observedAt: '2026-10-26T12:00:00.000Z',
            windows: [
              {
                window: 'five_hour',
                utilization: 0.45,
                resetsAt: '2999-01-01T18:30:00.000Z',
                observedAt: null,
              },
            ],
          },
        ],
      }),
    });
    renderApp({ route: '/tasks' });
    expect(await screen.findByText('5h 45%')).toBeInTheDocument();
    expect(screen.getByText('5h 45%').closest('a')).toHaveAttribute('href', '/usage');
    expect(screen.queryByText(/tokens today/)).not.toBeInTheDocument();
  });

  it('shows the waiting count in the Waiting for you group', async () => {
    routes({
      'GET /api/threads': [
        thread({ id: 'new', waitingForOwner: true, lastActivityAt: '2026-10-26T12:00:00.000Z' }),
        thread({ id: 'old', waitingForOwner: true, lastActivityAt: '2026-10-26T08:00:00.000Z' }),
        thread({ id: 'idle', waitingForOwner: false, lastActivityAt: '2026-10-25T08:00:00.000Z' }),
      ],
    });
    renderApp({ route: '/tasks' });
    const group = await screen.findByRole('region', { name: 'Waiting for you' });
    expect(group).toHaveTextContent('2');
  });

  it('marks the open thread with aria-current', async () => {
    routes({
      'GET /api/threads': [
        thread({ id: 'th-1', title: 'Open one' }),
        thread({ id: 'th-2', title: 'Other' }),
      ],
    });
    renderApp({ route: '/chat/th-1' });
    expect(await screen.findByRole('link', { name: /Open one/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.getByRole('link', { name: /Other/ })).not.toHaveAttribute('aria-current');
  });

  it('toggles the theme without a reload and stores the choice (GR-15)', async () => {
    window.localStorage.removeItem('jarvis.theme');
    routes();
    renderApp({ route: '/tasks' });
    const toggle = await screen.findByRole('button', { name: 'Dark theme' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(document.documentElement.dataset.theme).toBe('dark');
    await userEvent.click(toggle);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(window.localStorage.getItem('jarvis.theme')).toBe('light');
    expect(screen.getByRole('button', { name: 'Dark theme' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('collapses the sidebar to a rail and remembers it', async () => {
    window.localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
    routes({ 'GET /api/threads': [thread({ id: 'x', title: 'Hidden when collapsed' })] });
    renderApp({ route: '/tasks' });
    expect(await screen.findByText('Hidden when collapsed')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
    expect(screen.getByText('Hidden when collapsed')).not.toBeVisible();
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBe('1');
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    expect(screen.getByText('Hidden when collapsed')).toBeVisible();
  });

  it('shows the near-limit text with the bar value when usage is at 80% or more', async () => {
    routes({ 'GET /api/overview': overview({ usage: usage({ todayTokens: 17_000_000 }) }) });
    renderApp({ route: '/tasks' });
    const link = await screen.findByRole('link', { name: /17M \/ 20M tokens today/ });
    expect(link).toHaveTextContent('Near limit (85%)');
    expect(within(link).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '85');
  });

  it('shows Offline in the footer when the engine is unreachable, with Reconnecting in between', async () => {
    routes();
    renderApp({ route: '/tasks' });
    await screen.findByRole('heading', { name: 'Tasks' });
    FakeEventSource.current.open();
    FakeEventSource.current.fail();
    expect(await screen.findByRole('status', { name: 'Engine connection' })).toHaveTextContent(
      'Reconnecting',
    );
    FakeEventSource.current.fail(true);
    expect(screen.getByRole('status', { name: 'Engine connection' })).toHaveTextContent('Offline');
  });

  it('keeps the connection state readable in the collapsed rail', async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, '1');
    routes();
    renderApp({ route: '/tasks' });
    FakeEventSource.current.open();
    expect(await screen.findByRole('status', { name: 'Engine connection' })).toHaveTextContent(
      'Live',
    );
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('has a task panel slot in the window', async () => {
    routes();
    renderApp({ route: '/tasks' });
    await screen.findByRole('heading', { name: 'Tasks' });
    expect(screen.getByRole('complementary', { name: 'Task panel' })).toHaveAttribute(
      'id',
      'task-panel-slot',
    );
  });

  it('shows the budget banner when paused', async () => {
    routes({
      'GET /api/overview': overview({ usage: usage({ todayTokens: 20_000_000, paused: true }) }),
    });
    renderApp({ route: '/tasks' });
    expect(await screen.findByText('Paused: daily budget reached')).toBeInTheDocument();
  });

  it('warns about API billing when ANTHROPIC_API_KEY is detected', async () => {
    routes({
      'GET /api/connections': {
        billingEnvDetected: true,
        claudeSubscription: null,
        connections: [],
      },
    });
    renderApp({ route: '/tasks' });
    expect(await screen.findByRole('alert')).toHaveTextContent(/ANTHROPIC_API_KEY/);
  });

  it('warns about API billing when the login is not the subscription', async () => {
    routes({
      'GET /api/connections': {
        billingEnvDetected: false,
        claudeSubscription: false,
        connections: [],
      },
    });
    renderApp({ route: '/tasks' });
    expect(await screen.findByRole('alert')).toHaveTextContent(/not your subscription/);
  });

  it('shows the connection state and the offline banner, then recovers', async () => {
    routes();
    renderApp({ route: '/tasks' });
    await screen.findByRole('heading', { name: 'Tasks' });
    expect(screen.queryByText(/Changes are disabled/)).toBeInTheDocument(); // not live before open

    FakeEventSource.current.open();
    expect(await screen.findByRole('status', { name: 'Engine connection' })).toHaveTextContent(
      'Live',
    );
    expect(screen.queryByText(/Changes are disabled/)).not.toBeInTheDocument();

    FakeEventSource.current.fail(true);
    expect(await screen.findByText(/Changes are disabled/)).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Engine connection' })).toHaveTextContent('Offline');
    expect(screen.getByText(/Last seen/)).toBeInTheDocument();
  });
});

describe('useCanMutate', () => {
  function Probe() {
    return <button disabled={!useCanMutate()}>Send</button>;
  }

  it('disables mutations until the stream is live and while it is down', () => {
    renderWithProviders(<Probe />);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

    FakeEventSource.current.open();
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();

    FakeEventSource.current.fail();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });
});
