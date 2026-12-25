import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThreadDetailDto } from '@jarvis/shared';
import { stubFetch } from '../../test/fakeFetch';
import { overview, thread } from '../../test/fixtures';
import { renderApp } from '../../test/renderWithProviders';
import { run, taskDetail } from '../tasks/fixtures';

const KEY = 'jarvis.taskPanel';

function viewport(width: number) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => {
      const min = Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? 0);
      const max = Number(/max-width:\s*(\d+)px/.exec(query)?.[1] ?? Infinity);
      return {
        matches: width >= min && width <= max,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      } as unknown as MediaQueryList;
    }),
  );
}

const detail = (patch: Partial<ThreadDetailDto> = {}): ThreadDetailDto => ({
  ...thread({
    taskId: 'T-12',
    stage: 'Implementing',
    repo: 'o/r',
    branch: 'jarvis/T-12',
    ...patch,
  }),
  dispatcherSessionId: null,
  dispatcherBusy: false,
  activeRun: null,
  messages: [],
  ...patch,
});

async function open(thr: ThreadDetailDto, task = taskDetail({ prNumber: null, prUrl: null })) {
  stubFetch({
    'GET /api/overview': overview(),
    'GET /api/threads': [thr],
    'GET /api/threads/th-1': thr,
    'GET /api/tasks/T-12': task,
    'GET /api/connections': {
      billingEnvDetected: false,
      claudeSubscription: true,
      connections: [],
    },
  });
  const result = renderApp({ route: '/chat/th-1' });
  await screen.findByRole('complementary', { name: 'Task panel' });
  return result;
}

const slot = () => document.getElementById('task-panel-slot') as HTMLElement;

describe('TaskPanel', () => {
  beforeEach(() => {
    window.localStorage.clear();
    viewport(1440);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('shows facts, artifacts, runs with the total, and limits for a task thread', async () => {
    await open(detail());
    const panel = within(slot());
    expect(await panel.findByRole('heading', { name: 'Artifacts' })).toBeInTheDocument();
    expect(panel.queryByRole('heading', { name: 'Stages' })).not.toBeInTheDocument();
    expect(panel.getByRole('link', { name: 'o/r' })).toHaveAttribute(
      'href',
      'https://github.com/o/r',
    );
    expect(panel.getByText('jarvis/T-12')).toBeInTheDocument();
    expect(panel.getByText('PR — opens after review')).toBeInTheDocument();
    expect(panel.getByRole('link', { name: /^spec\.md/ })).toHaveAttribute(
      'href',
      '/tasks/T-12?artifact=spec.md',
    );
    // Runs: state as text, duration, total, link to the console.
    expect(panel.getByText('· completed')).toBeInTheDocument();
    expect(panel.getByText('· limit reached')).toBeInTheDocument();
    expect(panel.getByText('30m 00s')).toBeInTheDocument();
    expect(panel.getByText('$1.50')).toBeInTheDocument();
    expect(panel.getAllByRole('link', { name: /worker/ })[0]).toHaveAttribute(
      'href',
      expect.stringMatching(/^\/sessions\/ses-1\?run=/),
    );
    expect(panel.getByText('40/40 (latest run)')).toBeInTheDocument();
    expect(panel.getByText('CI fixes').nextElementSibling).toHaveTextContent('1/2');
  });

  it('links a Bitbucket repository to bitbucket.org', async () => {
    await open(detail({ repo: 'bitbucket:acme/widgets' }));

    expect(await screen.findByRole('link', { name: 'bitbucket:acme/widgets' })).toHaveAttribute(
      'href',
      'https://bitbucket.org/acme/widgets',
    );
  });

  it('links the PR when there is one', async () => {
    await open(detail({ prNumber: 34, prUrl: 'https://x.test/pr/34' }));
    expect(await within(slot()).findByRole('link', { name: 'PR #34 ↗' })).toHaveAttribute(
      'href',
      'https://x.test/pr/34',
    );
  });

  it('shows Stages instead of Artifacts while the task waits for the owner', async () => {
    await open(
      detail({ stage: 'Spec Review', waitingForOwner: true }),
      taskDetail({ stage: 'Spec Review' }),
    );
    const panel = within(slot());
    expect(await panel.findByRole('heading', { name: 'Stages' })).toBeInTheDocument();
    expect(panel.queryByRole('heading', { name: 'Artifacts' })).not.toBeInTheDocument();
    expect(
      panel.getAllByRole('listitem').filter((li) => li.getAttribute('aria-current')),
    ).toHaveLength(2);
  });

  it('renders nothing for a thread without a task', async () => {
    await open(detail({ taskId: null, stage: null, repo: null, branch: null }));
    await screen.findByRole('heading', { name: 'Add a page' });
    expect(slot()).toBeEmptyDOMElement();
  });

  it('renders nothing when the owner closed it, and the toggle brings it back', async () => {
    window.localStorage.setItem(KEY, '0');
    const user = userEvent.setup();
    await open(detail());
    const toggle = await screen.findByRole('button', { name: 'Task panel' });
    expect(slot()).toBeEmptyDOMElement();
    await user.click(toggle);
    expect(await within(slot()).findByRole('heading', { name: 'Facts' })).toBeInTheDocument();
    await user.click(within(slot()).getByRole('button', { name: 'Close task panel' }));
    expect(slot()).toBeEmptyDOMElement();
  });

  it('is not on other routes', async () => {
    stubFetch({
      'GET /api/overview': overview(),
      'GET /api/threads': [],
      'GET /api/connections': {
        billingEnvDetected: false,
        claudeSubscription: true,
        connections: [],
      },
    });
    renderApp({ route: '/config' });
    await screen.findByRole('complementary', { name: 'Task panel' });
    expect(slot()).toBeEmptyDOMElement();
  });

  it('closes the overlay on Escape and returns focus to the toggle', async () => {
    viewport(800);
    window.localStorage.setItem(KEY, '1');
    const user = userEvent.setup();
    await open(detail());
    await within(slot()).findByRole('heading', { name: 'Facts' });
    await user.keyboard('{Escape}');
    expect(slot()).toBeEmptyDOMElement();
    expect(screen.getByRole('button', { name: 'Task panel' })).toHaveFocus();
    expect(window.localStorage.getItem(KEY)).toBe('0');
  });

  it('keeps Escape for the page when the panel is a column', async () => {
    const user = userEvent.setup();
    await open(detail());
    await within(slot()).findByRole('heading', { name: 'Facts' });
    await user.keyboard('{Escape}');
    expect(within(slot()).getByRole('heading', { name: 'Facts' })).toBeInTheDocument();
  });

  it('lists the subagents and skills a run used, nested under their subagent', async () => {
    const startedAt = '2026-10-26T10:00:00.000Z';
    await open(
      detail(),
      taskDetail({
        runs: [
          run({
            steps: [
              {
                toolUseId: 's1',
                kind: 'skill',
                name: 'sdd-flow',
                startedAt,
                endedAt: startedAt,
                status: 'done',
                children: [],
              },
              {
                toolUseId: 'a1',
                kind: 'subagent',
                name: 'implementer',
                description: 'Lane A: engine',
                startedAt,
                endedAt: '2026-10-26T10:02:05.000Z',
                status: 'failed',
                children: [
                  {
                    toolUseId: 's2',
                    kind: 'skill',
                    name: 'drizzle',
                    startedAt,
                    status: 'interrupted',
                  },
                ],
              },
            ],
          }),
        ],
      }),
    );
    const list = within(await within(slot()).findByRole('list', { name: 'Subagents and skills' }));
    expect(list.getByText('sdd-flow')).toBeInTheDocument();
    expect(list.getByText('Lane A: engine')).toBeInTheDocument();
    expect(list.getByText(/2m 05s/)).toBeInTheDocument();
    expect(list.getByRole('img', { name: 'subagent' })).toBeInTheDocument();
    expect(list.getByText('failed')).toBeInTheDocument();
    const nested = within(list.getByRole('list', { name: 'Used by implementer' }));
    expect(nested.getByText('drizzle')).toBeInTheDocument();
    expect(nested.getByRole('img', { name: 'skill' })).toBeInTheDocument();
    expect(nested.getByText('interrupted')).toBeInTheDocument();
    expect(nested.getByText(/—/)).toBeInTheDocument();
  });

  it('refetches the task while a run is going, so new steps show up', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const startedAt = new Date().toISOString();
    const live = run({ status: 'running', endedAt: null, startedAt, steps: [] });
    let task = taskDetail({ runs: [live] });
    stubFetch({
      'GET /api/overview': overview(),
      'GET /api/threads': [detail()],
      'GET /api/threads/th-1': detail(),
      'GET /api/tasks/T-12': () => task,
      'GET /api/connections': {
        billingEnvDetected: false,
        claudeSubscription: true,
        connections: [],
      },
    });
    renderApp({ route: '/chat/th-1' });
    const panel = within(await screen.findByRole('complementary', { name: 'Task panel' }));
    await panel.findByText('· running');
    expect(panel.queryByText('reviewer')).not.toBeInTheDocument();

    task = taskDetail({
      runs: [
        {
          ...live,
          steps: [
            {
              toolUseId: 'a1',
              kind: 'subagent',
              name: 'reviewer',
              startedAt,
              status: 'running',
              children: [],
            },
          ],
        },
      ],
    });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await panel.findByText('reviewer')).toBeInTheDocument();
  });

  it('lists a run that is still going with its elapsed time', async () => {
    await open(
      detail(),
      taskDetail({
        runs: [run({ status: 'running', endedAt: null, startedAt: new Date().toISOString() })],
      }),
    );
    expect(await within(slot()).findByText('· running')).toBeInTheDocument();
  });
});

describe('TaskPanel gaps', () => {
  beforeEach(() => {
    window.localStorage.clear();
    viewport(1440);
  });
  afterEach(() => vi.unstubAllGlobals());

  async function openTwo(a: ThreadDetailDto, b: ThreadDetailDto) {
    stubFetch({
      'GET /api/overview': overview(),
      'GET /api/threads': [a, b],
      'GET /api/threads/th-1': a,
      'GET /api/threads/th-2': b,
      'GET /api/tasks/T-12': taskDetail({ prNumber: null, prUrl: null }),
      'GET /api/tasks/T-13': taskDetail({ id: 'T-13', prNumber: null, prUrl: null }),
      'GET /api/connections': {
        billingEnvDetected: false,
        claudeSubscription: true,
        connections: [],
      },
    });
    const result = renderApp({ route: '/chat/th-1' });
    await screen.findByRole('complementary', { name: 'Task panel' });
    return result;
  }

  const second = (patch: Partial<ThreadDetailDto> = {}) =>
    detail({ id: 'th-2', title: 'Other', taskId: 'T-13', branch: 'jarvis/T-13', ...patch });

  it('keeps the panel closed after the owner closed it and moved to another task thread', async () => {
    const user = userEvent.setup();
    const { router } = await openTwo(detail(), second());
    await user.click(await within(slot()).findByRole('button', { name: 'Close task panel' }));
    await router.navigate('/chat/th-2');
    await screen.findByRole('heading', { name: 'Other' });
    expect(slot()).toBeEmptyDOMElement();
    expect(window.localStorage.getItem(KEY)).toBe('0');
  });

  it('keeps the panel open when moving to another task thread', async () => {
    const { router } = await openTwo(detail(), second());
    await within(slot()).findByRole('heading', { name: 'Facts' });
    await router.navigate('/chat/th-2');
    expect(await within(slot()).findByText('jarvis/T-13')).toBeInTheDocument();
  });

  it('empties the slot when moving from a task thread to a thread without a task', async () => {
    const { router } = await openTwo(
      detail(),
      second({ taskId: null, stage: null, repo: null, branch: null }),
    );
    await within(slot()).findByRole('heading', { name: 'Facts' });
    await router.navigate('/chat/th-2');
    await screen.findByRole('heading', { name: 'Other' });
    expect(slot()).toBeEmptyDOMElement();
  });

  it('remembers the closed state across a remount', async () => {
    const user = userEvent.setup();
    const first = await open(detail());
    await user.click(await within(slot()).findByRole('button', { name: 'Close task panel' }));
    first.unmount();
    await open(detail());
    expect(slot()).toBeEmptyDOMElement();
  });

  it('names the close button and closes the panel with it', async () => {
    const user = userEvent.setup();
    await open(detail());
    await user.click(await within(slot()).findByRole('button', { name: 'Close task panel' }));
    expect(slot()).toBeEmptyDOMElement();
    expect(screen.getByRole('button', { name: 'Task panel' })).toHaveFocus();
  });

  it('shows a zero total when there are no runs', async () => {
    await open(detail(), taskDetail({ runs: [], prNumber: null, prUrl: null }));
    const panel = within(slot());
    expect(await panel.findByText('No runs yet.')).toBeInTheDocument();
    expect(panel.getByText('Total (notional)')).toBeInTheDocument();
    expect(panel.getByText('$0.00')).toBeInTheDocument();
  });

  it('shows a zero total when every run cost 0', async () => {
    await open(
      detail(),
      taskDetail({ runs: [run({ costUsd: 0 }), run({ id: 'run-2', costUsd: 0 })] }),
    );
    expect(await within(slot()).findByText('$0.00')).toBeInTheDocument();
  });

  it('sums the cost of every run into the total', async () => {
    await open(
      detail(),
      taskDetail({ runs: [run({ costUsd: 0.1 }), run({ id: 'run-2', costUsd: 0.25 })] }),
    );
    expect(await within(slot()).findByText('$0.35')).toBeInTheDocument();
  });

  it('names the model version a run worked on, when it was recorded', async () => {
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
    await open(
      detail(),
      taskDetail({
        runs: [
          run({
            modelUsage: {
              'claude-haiku-4-5-20251001': { ...usage, costUsd: 0.01 },
              'claude-opus-5-5': { ...usage, costUsd: 0.7 },
            },
          }),
        ],
      }),
    );
    expect(await within(slot()).findByText(/Opus 5\.5/)).toBeInTheDocument();
    expect(within(slot()).queryByText(/Haiku/)).not.toBeInTheDocument();
  });

  it('lists the newest run first', async () => {
    await open(
      detail(),
      taskDetail({
        runs: [
          run({ id: 'old', sessionId: 'ses-old', startedAt: '2026-10-26T09:00:00.000Z' }),
          run({ id: 'new', sessionId: 'ses-new', startedAt: '2026-10-26T12:00:00.000Z' }),
        ],
      }),
    );
    const links = await within(slot()).findAllByRole('link', { name: /worker/ });
    expect(links.map((l) => l.getAttribute('href'))).toEqual([
      '/sessions/ses-new?run=new',
      '/sessions/ses-old?run=old',
    ]);
  });

  it('keeps every run, in a stable order, when start times are equal', async () => {
    await open(
      detail(),
      taskDetail({
        runs: [run({ id: 'a' }), run({ id: 'b' })],
      }),
    );
    const links = await within(slot()).findAllByRole('link', { name: /worker/ });
    expect(links.map((l) => l.getAttribute('href'))).toEqual([
      '/sessions/ses-1?run=a',
      '/sessions/ses-1?run=b',
    ]);
  });

  it.each([
    ['running', '· running'],
    ['completed', '· completed'],
    ['failed', '· failed'],
    ['stopped', '· stopped'],
    ['limit_reached', '· limit reached'],
    ['interrupted', '· interrupted'],
  ] as const)('labels a %s run with text, not colour alone', async (status, label) => {
    await open(detail(), taskDetail({ runs: [run({ status, endedAt: null })] }));
    expect(await within(slot()).findByText(label)).toBeInTheDocument();
  });

  it('shows every artifact with ready or not yet, linking only the ready ones', async () => {
    await open(detail());
    const panel = within(slot());
    await panel.findByRole('heading', { name: 'Artifacts' });
    expect(panel.getAllByText('ready')).toHaveLength(2);
    expect(panel.getAllByText('not yet')).toHaveLength(3);
    expect(panel.getByRole('link', { name: /^context\.md/ })).toHaveAttribute(
      'href',
      '/tasks/T-12?artifact=context.md',
    );
    expect(panel.getByRole('link', { name: /^spec\.md/ })).toBeInTheDocument();
    expect(panel.queryByRole('link', { name: /^plan\.md/ })).not.toBeInTheDocument();
    // A chip that is not ready is dimmed and says so in its tooltip as well (GR-22).
    expect(panel.getByTitle('plan.md: not yet')).toBeInTheDocument();
    expect(panel.getByText('plan.md')).toBeInTheDocument();
    expect(panel.getByText('tasks.md')).toBeInTheDocument();
    expect(panel.getByText('result.md')).toBeInTheDocument();
  });

  it('says there are no artifacts when the list is empty', async () => {
    await open(detail(), taskDetail({ artifacts: [] }));
    expect(await within(slot()).findByText('No artifacts yet.')).toBeInTheDocument();
  });

  it('shows the facts with an alert when the task fails to load', async () => {
    stubFetch({
      'GET /api/overview': overview(),
      'GET /api/threads': [detail()],
      'GET /api/threads/th-1': detail(),
      'GET /api/tasks/T-12': () => new Response('boom', { status: 500 }),
      'GET /api/connections': {
        billingEnvDetected: false,
        claudeSubscription: true,
        connections: [],
      },
    });
    renderApp({ route: '/chat/th-1' });
    const panel = within(await screen.findByRole('complementary', { name: 'Task panel' }));
    expect(await panel.findByRole('alert')).toHaveTextContent(/could not load the task/i);
    expect(panel.getByRole('link', { name: 'o/r' })).toBeInTheDocument();
    expect(panel.getByText('jarvis/T-12')).toBeInTheDocument();
    expect(panel.getByText('PR — opens after review')).toBeInTheDocument();
    expect(panel.queryByText('Loading task…')).not.toBeInTheDocument();
  });

  it('shows the facts while the task is still loading', async () => {
    stubFetch({
      'GET /api/overview': overview(),
      'GET /api/threads': [detail()],
      'GET /api/threads/th-1': detail(),
      'GET /api/tasks/T-12': () => new Promise<Response>(() => undefined),
      'GET /api/connections': {
        billingEnvDetected: false,
        claudeSubscription: true,
        connections: [],
      },
    });
    renderApp({ route: '/chat/th-1' });
    const panel = within(await screen.findByRole('complementary', { name: 'Task panel' }));
    expect(await panel.findByText('Loading task…')).toBeInTheDocument();
    expect(panel.getByText('jarvis/T-12')).toBeInTheDocument();
  });

  it('shows a dash for turns when there are no runs', async () => {
    await open(detail(), taskDetail({ runs: [] }));
    const panel = within(slot());
    await panel.findByRole('heading', { name: 'Limits' });
    expect(panel.getByText('Turns').nextElementSibling).toHaveTextContent('—');
  });

  it('takes turns from the latest run, not the first listed', async () => {
    await open(
      detail(),
      taskDetail({
        runs: [
          run({ id: 'new', startedAt: '2026-10-26T12:00:00.000Z', turns: 7, maxTurns: 25 }),
          run({ id: 'old', startedAt: '2026-10-26T09:00:00.000Z', turns: 40, maxTurns: 40 }),
        ],
      }),
    );
    expect(await within(slot()).findByText('7/25 (latest run)')).toBeInTheDocument();
  });

  it('shows the start time as a time element and the attempt counters', async () => {
    await open(detail());
    const panel = within(slot());
    await panel.findByRole('heading', { name: 'Limits' });
    expect(panel.getByText('Started').nextElementSibling?.querySelector('time')).toHaveAttribute(
      'datetime',
      '2026-10-26T10:00:00.000Z',
    );
    expect(panel.getByText('Checks').nextElementSibling).toHaveTextContent('0/3');
    expect(panel.getByText('CI fixes')).toBeInTheDocument();
    expect(panel.getByText('Reviews').nextElementSibling).toHaveTextContent('0/3');
  });

  it('shows a placeholder when the thread has no repo or branch', async () => {
    await open(detail({ repo: null, branch: null }));
    const panel = within(slot());
    expect(await panel.findByText('No repo')).toBeInTheDocument();
    expect(panel.queryByRole('link', { name: 'o/r' })).not.toBeInTheDocument();
  });

  it('keeps the full branch name in the title', async () => {
    const branch = 'jarvis/T-12-a-very-long-branch-name-that-the-panel-truncates-somewhere';
    await open(detail({ branch }));
    expect(await within(slot()).findByText(branch)).toHaveAttribute('title', branch);
  });

  it('ignores Escape that starts inside a dialog', async () => {
    viewport(800);
    window.localStorage.setItem(KEY, '1');
    await open(detail());
    await within(slot()).findByRole('heading', { name: 'Facts' });
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const input = document.createElement('input');
    dialog.append(input);
    document.body.append(dialog);
    const user = userEvent.setup();
    input.focus();
    await user.keyboard('{Escape}');
    expect(within(slot()).getByRole('heading', { name: 'Facts' })).toBeInTheDocument();
    dialog.remove();
  });

  it('moves focus into the overlay when the owner opens it, and back on Escape', async () => {
    viewport(800);
    window.localStorage.setItem(KEY, '0');
    const user = userEvent.setup();
    await open(detail());
    const toggle = await screen.findByRole('button', { name: 'Task panel' });
    await user.click(toggle);
    const close = await within(slot()).findByRole('button', { name: 'Close task panel' });
    expect(close).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(slot()).toBeEmptyDOMElement();
    expect(toggle).toHaveFocus();
  });

  it('leaves focus on the toggle when the column opens', async () => {
    window.localStorage.setItem(KEY, '0');
    const user = userEvent.setup();
    await open(detail());
    const toggle = await screen.findByRole('button', { name: 'Task panel' });
    await user.click(toggle);
    await within(slot()).findByRole('heading', { name: 'Facts' });
    expect(toggle).toHaveFocus();
  });

  it('does not take focus when the overlay is already open from storage', async () => {
    viewport(800);
    window.localStorage.setItem(KEY, '1');
    await open(detail());
    await within(slot()).findByRole('heading', { name: 'Facts' });
    expect(within(slot()).getByRole('button', { name: 'Close task panel' })).not.toHaveFocus();
  });
});
