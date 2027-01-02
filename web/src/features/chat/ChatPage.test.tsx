import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  JarvisConfigSchema,
  type ConfigDto,
  type MessageDto,
  type ThreadDetailDto,
} from '@jarvis/shared';
import { FakeEventSource } from '../../test/FakeEventSource';
import { stubFetch, type FakeRoutes } from '../../test/fakeFetch';
import { overview, thread, usage } from '../../test/fixtures';
import { run, taskDetail } from '../tasks/fixtures';
import { renderWithProviders } from '../../test/renderWithProviders';
import { ChatPage } from './ChatPage';

const AT = '2026-10-26T10:00:00.000Z';
const ANSWERED_AT = '2026-10-26T12:32:00.000Z';

type Body = Record<string, unknown>;

function detail(messages: MessageDto[], patch: Partial<ThreadDetailDto> = {}): ThreadDetailDto {
  return {
    ...thread({
      taskId: 'T-12',
      stage: 'Spec Review',
      prNumber: 34,
      prUrl: 'https://x.test/pr/34',
    }),
    dispatcherSessionId: 'sess-1',
    dispatcherBusy: false,
    activeRun: null,
    messages,
    ...patch,
  };
}

const base = {
  id: 'm1',
  threadId: 'th-1',
  taskId: null,
  createdAt: AT,
  answer: null,
  answeredAt: null,
};
const msg = (patch: Record<string, unknown>) => ({ ...base, ...patch }) as MessageDto;

function renderChat(route: string, routes: FakeRoutes, { live = true }: { live?: boolean } = {}) {
  const spy = stubFetch({
    'GET /api/overview': overview(),
    'GET /api/providers': { executors: [{ name: 'claude', label: 'Claude', isDefault: true }] },
    'GET /api/threads': [thread()],
    ...routes,
  });
  const result = renderWithProviders(
    <Routes>
      <Route path="/chat/:threadId?" element={<ChatPage />} />
    </Routes>,
    { route },
  );
  if (live) FakeEventSource.current.open();
  return { spy, ...result };
}

/** JSON bodies of the POSTs sent to `path`. */
function posts(spy: ReturnType<typeof stubFetch>, path: string): Body[] {
  return spy.mock.calls
    .filter(([url, init]) => String(url) === path && init?.method === 'POST')
    .map(([, init]) => JSON.parse(String(init?.body)) as Body);
}

/** How many POSTs went to `path` (for commands without a body). */
const postCount = (spy: ReturnType<typeof stubFetch>, path: string): number =>
  spy.mock.calls.filter(([url, init]) => String(url) === path && init?.method === 'POST').length;

const openThread = (messages: MessageDto[], patch: Partial<ThreadDetailDto> = {}) =>
  renderChat('/chat/th-1', { 'GET /api/threads/th-1': detail(messages, patch) });

describe('new thread', () => {
  it('shows why an executor cannot be picked and until when one is limited', async () => {
    renderChat('/chat', {
      'GET /api/providers': {
        executors: [
          {
            name: 'claude',
            label: 'Claude',
            isDefault: true,
            limitedUntil: '2027-01-26T19:30:00Z',
          },
          {
            name: 'codex',
            label: 'Codex',
            isDefault: false,
            unavailable: 'Codex is not logged in',
          },
        ],
      },
    });

    expect(await screen.findByRole('option', { name: /Codex is not logged in/ })).toBeDisabled();
    expect(screen.getByRole('option', { name: /Claude — limit until/ })).toBeEnabled();
  });

  it('creates a thread from the first message and opens it', async () => {
    const user = userEvent.setup();
    const created = detail([], {
      id: 'th-9',
      title: 'Build the course page',
      taskId: null,
      stage: null,
    });
    const { spy } = renderChat('/chat', {
      'POST /api/threads': created,
      'GET /api/threads/th-9': created,
    });

    await user.type(
      await screen.findByRole('textbox', { name: 'Message' }),
      'Build the course page{Enter}',
    );

    expect(
      await screen.findByRole('heading', { name: 'Build the course page' }),
    ).toBeInTheDocument();
    expect(posts(spy, '/api/threads')).toEqual([{ text: 'Build the course page' }]);
  });

  it('fills the composer from an example prompt', async () => {
    const user = userEvent.setup();
    renderChat('/chat', {});
    await user.click(await screen.findByRole('button', { name: /Що в Notion сказано про/ }));
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(
      'Що в Notion сказано про…',
    );
  });
});

describe('composer', () => {
  it('sends on Enter and inserts a newline on Shift+Enter', async () => {
    const user = userEvent.setup();
    const { spy } = openThread([]);
    const box = await screen.findByRole('textbox', { name: 'Message' });

    await user.type(box, 'line one{Shift>}{Enter}{/Shift}line two');
    expect(box).toHaveValue('line one\nline two');
    expect(posts(spy, '/api/threads/th-1/messages')).toHaveLength(0);

    await user.type(box, '{Enter}');
    expect(posts(spy, '/api/threads/th-1/messages')).toEqual([{ text: 'line one\nline two' }]);
    expect(box).toHaveValue('');
  });

  it('is disabled with an explanation while the engine is offline', async () => {
    renderChat('/chat/th-1', { 'GET /api/threads/th-1': detail([]) }, { live: false });
    expect(await screen.findByRole('textbox', { name: 'Message' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByText("Engine offline — messages can't be sent")).toBeInTheDocument();
  });

  it('explains the budget pause but stays active', async () => {
    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([]),
      'GET /api/overview': overview({ usage: usage({ paused: true }) }),
    });
    expect(await screen.findByText(/Daily budget reached/)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled();
  });

  it('shows the thinking indicator while the dispatcher is busy', async () => {
    openThread([], { dispatcherBusy: true });
    expect(await screen.findByText('Jarvis is thinking…')).toBeInTheDocument();
  });

  it('shows what the running worker is doing, and nothing when no run is live', async () => {
    const startedAt = new Date(Date.now() - 125_000).toISOString();
    openThread([], {
      activeRun: {
        runId: 'r-1',
        role: 'worker',
        taskId: 'T-12',
        startedAt,
        note: 'Applying fixes: icon, sticky band',
        tool: 'Edit client/src/Chart.tsx',
      },
    });
    const row = await screen.findByRole('status', { name: 'Jarvis is working' });
    expect(row).toHaveTextContent('Jarvis is working…');
    expect(row).toHaveTextContent('worker of T-12');
    expect(row).toHaveTextContent('2 min');
    expect(row).toHaveTextContent('Applying fixes: icon, sticky band');
    expect(row).toHaveTextContent('Edit client/src/Chart.tsx');
    expect(screen.queryByText('Jarvis is thinking…')).not.toBeInTheDocument();
  });

  it('shows no working row without an active run', async () => {
    openThread([]);
    await screen.findByRole('log', { name: 'Messages' });
    expect(screen.queryByText('Jarvis is working…')).not.toBeInTheDocument();
  });

  it('marks a queued message and offers Retry on a failed one', async () => {
    const user = userEvent.setup();
    const { spy } = openThread([
      msg({
        id: 'q',
        kind: 'owner',
        body: { text: 'queued text', delivery: 'queued', source: 'owner' },
      }),
      msg({
        id: 'f',
        kind: 'owner',
        body: { text: 'failed text', delivery: 'failed', source: 'owner' },
      }),
    ]);
    expect(await screen.findByText('Queued')).toBeInTheDocument();
    expect(screen.getByText('failed to send')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(posts(spy, '/api/threads/th-1/messages')).toEqual([{ text: 'failed text' }]);
  });

  it('offers Send now on a message that waits for the task worker, and hands it to the dispatcher', async () => {
    const user = userEvent.setup();
    const spy = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([
        msg({
          id: 'w',
          taskId: 'T-12',
          kind: 'owner',
          body: { text: 'hold on', delivery: 'queued', source: 'owner' },
        }),
        msg({
          id: 'd',
          kind: 'owner',
          body: { text: 'for the dispatcher', delivery: 'queued', source: 'owner' },
        }),
      ]),
      'POST /api/messages/w/send-now': { status: 204, body: null },
    }).spy;

    await user.click(await screen.findByRole('button', { name: 'Send now' }));

    expect(screen.getAllByRole('button', { name: 'Send now' })).toHaveLength(1);
    expect(
      spy.mock.calls.some(
        ([url, init]) => String(url) === '/api/messages/w/send-now' && init?.method === 'POST',
      ),
    ).toBe(true);
  });

  it("switches the task's model from the header and marks a task on hold", async () => {
    const user = userEvent.setup();
    const spy = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([], { held: true, model: null }),
      'PUT /api/tasks/T-12/model': { status: 204, body: null },
    }).spy;

    expect(await screen.findByText('⏸ On hold')).toBeInTheDocument();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Model' }), 'fable');

    const put = spy.mock.calls.find(
      ([url, init]) => String(url) === '/api/tasks/T-12/model' && init?.method === 'PUT',
    );
    expect(JSON.parse(String(put?.[1]?.body))).toEqual({ model: 'fable' });
  });

  it('names the configured model for a task without one, and only shows the model once the task is over', async () => {
    const view = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([], { model: null }),
      'GET /api/config': {
        valid: true,
        path: '/home/me/.jarvis/jarvis.config.json',
        loadedAt: AT,
        config: JarvisConfigSchema.parse({ repo: { path: '/work/repo' } }),
        usage: { ...usage(), byRole: { dispatcher: 0, worker: 0 }, byTask: [] },
        repository: { checkCommands: [], devCommand: null, warning: null },
        profile: {
          soul: { path: '/home/me/.jarvis/SOUL.md', content: null, modifiedAt: null },
          user: { path: '/home/me/.jarvis/USER.md', content: null, modifiedAt: null },
        },
      } satisfies ConfigDto,
    });
    expect(await screen.findByRole('option', { name: 'Sonnet (default)' })).toBeInTheDocument();
    view.unmount();

    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([], { stage: 'Done', model: 'opus' }),
    });
    const select = await screen.findByRole('combobox', { name: 'Model' });
    expect(select).toHaveValue('opus');
    expect(select).toBeDisabled();
  });

  it('archives the open thread from the thread menu and brings an archived one back', async () => {
    const user = userEvent.setup();
    const spy = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([], { archived: true }),
      'POST /api/threads/th-1/unarchive': { status: 204, body: null },
    }).spy;

    expect(await screen.findByText('Archived', { selector: 'span' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Thread actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Unarchive thread' }));

    expect(postCount(spy, '/api/threads/th-1/unarchive')).toBe(1);
  });

  it('deletes the open thread after a confirmation and returns to the new chat', async () => {
    const user = userEvent.setup();
    const spy = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([]),
      // Response.json cannot carry a 204, so the fake answers 200; `del` ignores the body.
      'DELETE /api/threads/th-1': { status: 200, body: null },
    }).spy;
    const deletes = () => spy.mock.calls.filter(([, init]) => init?.method === 'DELETE').length;

    await screen.findByRole('button', { name: 'Thread actions' });
    await user.click(screen.getByRole('button', { name: 'Thread actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete thread' }));
    expect(deletes()).toBe(0);
    expect(
      screen.getByText(/permanently removes the chat, its tasks and runs/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Delete thread' }));

    await waitFor(() => expect(deletes()).toBe(1));
    expect(
      await screen.findByRole('heading', { name: 'Опишіть задачу або поставте питання' }),
    ).toBeInTheDocument();
  });

  it('keeps the dialog open and shows the engine message when the delete is refused', async () => {
    const user = userEvent.setup();
    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([]),
      'DELETE /api/threads/th-1': {
        status: 409,
        body: { code: 'thread_busy', message: 'Thread has an active task T-12 — cancel it first' },
      },
    });

    await user.click(await screen.findByRole('button', { name: 'Thread actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete thread' }));
    await user.click(screen.getByRole('button', { name: 'Delete thread' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('cancel it first');
  });

  it('deletes one message after a confirmation, and keeps the dialog with the refusal on a 409', async () => {
    const user = userEvent.setup();
    let refuse = true;
    const spy = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([
        msg({ id: 'm-j', kind: 'jarvis', body: { text: 'Hello there' } }),
        msg({ id: 'm-s', kind: 'system', body: { text: 'Task started' } }),
        msg({
          id: 'm-card',
          kind: 'question',
          body: { taskId: 'T-12', question: 'Which?', options: [] },
        }),
      ]),
      'DELETE /api/threads/th-1/messages/m-j': () =>
        refuse
          ? {
              status: 409,
              body: { code: 'card_open', message: 'Answer or dismiss this card first' },
            }
          : { status: 200, body: null },
    }).spy;
    const deletes = () => spy.mock.calls.filter(([, init]) => init?.method === 'DELETE').length;

    await screen.findByText('Hello there');
    // One button for the Jarvis message and one for the system line; none for the open card.
    expect(screen.getAllByRole('button', { name: 'Delete message' })).toHaveLength(2);

    await user.click(screen.getAllByRole('button', { name: 'Delete message' })[0]!);
    expect(deletes()).toBe(0);
    expect(screen.getByText('It is removed permanently.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Answer or dismiss this card first');

    refuse = false;
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('It is removed permanently.')).toBeNull());
    expect(deletes()).toBe(2);
  });

  it('holds and resumes the task from the thread menu', async () => {
    const user = userEvent.setup();
    const spy = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([]),
      'POST /api/tasks/T-12/hold': { status: 204, body: null },
    }).spy;

    await user.click(await screen.findByRole('button', { name: 'Thread actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Hold task' }));

    expect(
      spy.mock.calls.some(
        ([url, init]) => String(url) === '/api/tasks/T-12/hold' && init?.method === 'POST',
      ),
    ).toBe(true);
  });

  it('shows a send that never reached the engine as failed, with Retry', async () => {
    const user = userEvent.setup();
    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([]),
      'POST /api/threads/th-1/messages': { status: 500, body: { code: 'boom', message: 'No' } },
    });
    await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'hello{Enter}');
    expect(await screen.findByText('failed to send')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});

describe('executor selector', () => {
  const executor = () => screen.findByRole('combobox', { name: 'Executor' });
  const noTask = { taskId: null, stage: null };

  it('offers the supported executors in a new thread and sends the choice', async () => {
    const user = userEvent.setup();
    const created = detail([], { id: 'th-9', ...noTask });
    const { spy } = renderChat('/chat', {
      'POST /api/threads': created,
      'GET /api/threads/th-9': created,
    });
    const select = await executor();
    expect(select).toHaveTextContent('Claude');
    expect(select).toBeEnabled();

    await user.selectOptions(select, 'claude');
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Build it{Enter}');
    await waitFor(() =>
      expect(posts(spy, '/api/threads')).toEqual([{ text: 'Build it', provider: 'claude' }]),
    );
  });

  it('can be chosen in a thread without an active task and is left out when untouched', async () => {
    const user = userEvent.setup();
    const { spy } = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([], noTask),
      'POST /api/threads/th-1/messages': { status: 204 },
    });
    expect(await executor()).toBeEnabled();
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'hello{Enter}');
    await waitFor(() =>
      expect(posts(spy, '/api/threads/th-1/messages')).toEqual([{ text: 'hello' }]),
    );
  });

  it('sends the choice once, not with later messages', async () => {
    const user = userEvent.setup();
    const { spy } = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([], noTask),
      'POST /api/threads/th-1/messages': { status: 204 },
      'GET /api/providers': {
        executors: [
          { name: 'claude', label: 'Claude', isDefault: true },
          { name: 'codex', label: 'Codex', isDefault: false },
        ],
      },
    });
    await user.selectOptions(await executor(), 'codex');
    const box = screen.getByRole('textbox', { name: 'Message' });
    await user.type(box, 'one{Enter}');
    await waitFor(() => expect(posts(spy, '/api/threads/th-1/messages')).toHaveLength(1));
    await user.type(box, 'two{Enter}');
    await waitFor(() =>
      expect(posts(spy, '/api/threads/th-1/messages')).toEqual([
        { text: 'one', provider: 'codex' },
        { text: 'two' },
      ]),
    );
  });

  it("only shows the active task's executor", async () => {
    openThread([], { stage: 'Implementing' });
    expect(await executor()).toBeDisabled();
  });
});

describe('thread header and menu', () => {
  it('links to the task and the PR and shows the stage', async () => {
    openThread([]);
    expect(await screen.findByRole('link', { name: 'T-12 →' })).toHaveAttribute(
      'href',
      '/tasks/T-12',
    );
    expect(screen.getByRole('link', { name: 'PR #34 ↗' })).toHaveAttribute(
      'href',
      'https://x.test/pr/34',
    );
    // GR-22: the status block shows the stage; the header keeps the chips and no stage badge.
    const header = screen.getByRole('heading', { level: 1 }).closest('header')!;
    expect(within(header).queryByText('Spec Review')).not.toBeInTheDocument();
  });

  it('cancels the task only after confirmation', async () => {
    const user = userEvent.setup();
    const { spy } = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([]),
      'POST /api/tasks/T-12/cancel': {},
    });
    await user.click(await screen.findByRole('button', { name: 'Thread actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Cancel task' }));
    expect(spy.mock.calls.some(([url]) => String(url).endsWith('/cancel'))).toBe(false);

    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel task' }),
    );
    await screen.findByRole('button', { name: 'Thread actions' });
    expect(spy.mock.calls.some(([url]) => String(url) === '/api/tasks/T-12/cancel')).toBe(true);
  });

  it('Status in a task thread shows the status card and sends nothing to the worker', async () => {
    const user = userEvent.setup();
    const { spy } = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([
        msg({
          kind: 'status',
          body: {
            taskId: 'T-12',
            stage: 'Implementing',
            workerSessionId: null,
            startedAt: null,
            steps: [{ label: 'context', state: 'active' }],
            checks: { used: 0, max: 3 },
            ciFixes: { used: 0, max: 3 },
            reviews: { used: 0, max: 3 },
          },
        }),
      ]),
    });
    await user.click(await screen.findByRole('button', { name: 'Thread actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Status' }));

    expect(screen.getByRole('article', { name: 'Status of T-12' })).toHaveFocus();
    expect(posts(spy, '/api/threads/th-1/messages')).toEqual([]);
  });

  it('Status in a thread without a task asks the dispatcher', async () => {
    const user = userEvent.setup();
    const { spy } = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([], { taskId: null, stage: null }),
      'POST /api/threads/th-1/messages': {},
    });
    await user.click(await screen.findByRole('button', { name: 'Thread actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Status' }));

    expect(posts(spy, '/api/threads/th-1/messages')).toHaveLength(1);
  });

  it('opens the dispatcher session from the menu', async () => {
    const user = userEvent.setup();
    openThread([]);
    await user.click(await screen.findByRole('button', { name: 'Thread actions' }));
    expect(screen.getByRole('menuitem', { name: 'Open dispatcher session' })).toHaveAttribute(
      'href',
      '/sessions/sess-1',
    );
  });
});

describe('message kinds', () => {
  it('renders a Jarvis message as Markdown', async () => {
    openThread([msg({ kind: 'jarvis', body: { text: 'Done with **bold** text' } })]);
    expect((await screen.findByText('bold')).tagName).toBe('STRONG');
  });

  it('renders raw HTML in a message as text, not elements', async () => {
    const { container } = openThread([
      msg({ id: 'j', kind: 'jarvis', body: { text: '<img src=x onerror=alert(1)> <b>hi</b>' } }),
      msg({ id: 's', kind: 'system', body: { text: '<script>alert(1)</script>' } }),
    ]);
    await screen.findByText(/<img src=x/);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(screen.getByText('<script>alert(1)</script>')).toBeInTheDocument();
  });

  it('renders ci and review owner messages as system cards, not owner bubbles', async () => {
    const user = userEvent.setup();
    openThread([
      msg({
        id: 'c',
        kind: 'owner',
        body: { text: 'check lint failed', delivery: 'delivered', source: 'ci' },
      }),
      msg({
        id: 'r',
        kind: 'owner',
        body: { text: 'please rename', delivery: 'delivered', source: 'review' },
      }),
    ]);
    // Consecutive system lines collapse into one line (GR-22) that opens to both.
    await user.click(await screen.findByRole('button', { name: /2 system updates/ }));
    expect(screen.getByText('CI: check lint failed')).toBeInTheDocument();
    expect(screen.getByText('Review: please rename')).toBeInTheDocument();
    expect(screen.queryByText('Queued')).not.toBeInTheDocument();
    expect(screen.getAllByRole('article', { name: 'System' })).toHaveLength(2);
  });

  it('collapses consecutive system lines and expands them in feed order (GR-22)', async () => {
    const user = userEvent.setup();
    openThread([
      msg({ id: 'j1', kind: 'jarvis', body: { text: 'Before' } }),
      msg({ id: 's1', kind: 'system', body: { text: 'first line' } }),
      msg({ id: 's2', kind: 'system', body: { text: 'second line' } }),
      msg({ id: 's3', kind: 'system', body: { text: 'third line' } }),
      msg({ id: 'j2', kind: 'jarvis', body: { text: 'After' } }),
      msg({ id: 's4', kind: 'system', body: { text: 'lone line' } }),
    ]);
    const groups = await screen.findAllByRole('group', { name: 'System messages' });
    // Two blocks: the three neighbours, and the single line after the answer.
    expect(groups).toHaveLength(2);
    const first = within(groups[0]!);
    // Collapsed: one line, no newest line beneath it.
    expect(first.queryAllByRole('article', { name: 'System' })).toHaveLength(0);
    const toggle = first.getByRole('button', { name: /3 system updates/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    // A lone line is shown as it is.
    expect(
      within(groups[1]!).queryByRole('button', { name: /system updates/ }),
    ).not.toBeInTheDocument();
    expect(within(groups[1]!).getByText('lone line')).toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const lines = first.getAllByRole('article', { name: 'System' });
    expect(lines.map((line) => line.textContent)).toEqual([
      expect.stringContaining('first line'),
      expect.stringContaining('second line'),
      expect.stringContaining('third line'),
    ]);
  });

  it('keeps the time of a message out of sight but reachable (GR-22)', async () => {
    const { container } = openThread([
      msg({ id: 'j', kind: 'jarvis', body: { text: 'Hello there' } }),
    ]);
    await screen.findByText('Hello there');
    const time = container.querySelector('time');
    expect(time).not.toBeNull();
    expect(time).toHaveAttribute('title');
    expect(time).toHaveAttribute('datetime');
  });

  it('renders a status card with steps and counters', async () => {
    openThread([
      msg({
        kind: 'status',
        body: {
          taskId: 'T-12',
          stage: 'Implementing',
          workerSessionId: 'ses-9',
          startedAt: new Date(Date.now() - 5 * 60_000 - 5_000).toISOString(),
          steps: [
            { label: 'context', state: 'done' },
            { label: 'implementing 3/5', state: 'active' },
          ],
          checks: { used: 2, max: 3 },
          ciFixes: { used: 0, max: 3 },
          reviews: { used: 1, max: 3 },
        },
      }),
    ]);
    const card = await screen.findByRole('article', { name: 'Status of T-12' });
    expect(within(card).getByText('checks 2/3')).toBeInTheDocument();
    expect(within(card).getByText(/implementing 3\/5/)).toBeInTheDocument();
    expect(within(card).getByText(/elapsed 5m/)).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: 'Open task →' })).toHaveAttribute(
      'href',
      '/tasks/T-12',
    );
    expect(within(card).getByRole('link', { name: 'Console' })).toHaveAttribute(
      'href',
      '/sessions/ses-9',
    );
  });

  it('omits the console link until the worker has a session', async () => {
    openThread([
      msg({
        kind: 'status',
        body: {
          taskId: 'T-12',
          stage: 'Context',
          workerSessionId: null,
          startedAt: null,
          steps: [{ label: 'context', state: 'active' }],
          checks: { used: 0, max: 3 },
          ciFixes: { used: 0, max: 3 },
          reviews: { used: 0, max: 3 },
        },
      }),
    ]);
    const card = await screen.findByRole('article', { name: 'Status of T-12' });
    expect(within(card).queryByRole('link', { name: 'Console' })).toBeNull();
    expect(within(card).queryByText(/elapsed/)).toBeNull();
  });

  it('renders a result card with PR and result links', async () => {
    openThread([
      msg({
        kind: 'result',
        body: { taskId: 'T-12', summary: 'PR is ready', prUrl: 'https://x.test/pr/34' },
      }),
    ]);
    expect(await screen.findByRole('link', { name: 'Open PR ↗' })).toHaveAttribute(
      'href',
      'https://x.test/pr/34',
    );
    expect(screen.getByRole('link', { name: 'Open result.md' })).toHaveAttribute(
      'href',
      '/tasks/T-12?artifact=result.md',
    );
  });
});

describe('answerable cards', () => {
  const decision = (patch: Record<string, unknown> = {}) =>
    msg({
      id: 'd1',
      kind: 'decision',
      body: { taskId: 'T-12', summary: 'Spec and plan ready', artifacts: ['spec.md', 'plan.md'] },
      ...patch,
    });

  it('approves a decision', async () => {
    const user = userEvent.setup();
    const { spy } = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([decision()]),
      'POST /api/messages/d1/answer': {},
    });
    const artifacts = within(await screen.findByRole('list', { name: 'Artifacts' }));
    expect(artifacts.getByRole('button', { name: '▸ spec.md' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(artifacts.getAllByRole('link', { name: 'open full →' })[0]).toHaveAttribute(
      'href',
      '/tasks/T-12?artifact=spec.md',
    );
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(posts(spy, '/api/messages/d1/answer')).toEqual([{ decision: 'approve' }]);
  });

  describe('the spec page (ADR-0033)', () => {
    const withPage = () =>
      decision({
        body: {
          taskId: 'T-12',
          summary: 'Spec and plan ready',
          artifacts: ['spec.md', 'plan.md'],
          explain: true,
        },
      });
    const fromFrame = (data: unknown, frame: HTMLIFrameElement) =>
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data, source: frame.contentWindow }));
      });
    const reply = (markdown: string) => ({
      source: 'jarvis-explain',
      message: { type: 'visual-explainer:response', markdown },
    });

    it('leads with the page and keeps spec.md and plan.md for agents', async () => {
      openThread([withPage()]);

      expect(await screen.findByRole('button', { name: 'Open the spec page' })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /Open in a new tab/ })).toHaveAttribute(
        'href',
        '/api/tasks/T-12/explain',
      );
      expect(screen.queryByRole('list', { name: 'Artifacts' })).not.toBeInTheDocument();
    });

    it('opens the page in a sandboxed frame without the app origin', async () => {
      const user = userEvent.setup();
      openThread([withPage()]);

      await user.click(await screen.findByRole('button', { name: 'Open the spec page' }));
      const frame = screen.getByTitle('Spec page for T-12');

      expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
      expect(frame).toHaveAttribute('src', '/api/tasks/T-12/explain');
    });

    it('puts a reply from the page into the composer, and sends nothing', async () => {
      const user = userEvent.setup();
      const { spy } = renderChat('/chat/th-1', {
        'GET /api/threads/th-1': detail([withPage()]),
        'POST /api/threads/th-1/messages': {},
      });
      await user.click(await screen.findByRole('button', { name: 'Open the spec page' }));
      const frame = screen.getByTitle('Spec page for T-12') as HTMLIFrameElement;

      fromFrame(reply('## Answers\n- retention: 30 days'), frame);

      expect(await screen.findByDisplayValue(/retention: 30 days/)).toBeInTheDocument();
      expect(posts(spy, '/api/threads/th-1/messages')).toEqual([]);
    });

    it('ignores a message that does not come from the frame', async () => {
      const user = userEvent.setup();
      openThread([withPage()]);
      await user.click(await screen.findByRole('button', { name: 'Open the spec page' }));

      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', { data: reply('forged'), source: window }),
        );
      });

      expect(screen.queryByDisplayValue('forged')).not.toBeInTheDocument();
    });

    it('keeps the Markdown preview for a card without a page', async () => {
      openThread([decision()]);

      expect(await screen.findByRole('list', { name: 'Artifacts' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Open the spec page' })).not.toBeInTheDocument();
    });
  });

  it('requests changes with a comment', async () => {
    const user = userEvent.setup();
    const { spy } = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([decision()]),
      'POST /api/messages/d1/answer': {},
    });
    await user.click(await screen.findByRole('button', { name: 'Request changes' }));
    const send = screen.getByRole('button', { name: 'Send changes' });
    expect(send).toBeDisabled();
    await user.type(screen.getByRole('textbox', { name: 'What should change' }), 'Split the plan');
    await user.click(send);
    expect(posts(spy, '/api/messages/d1/answer')).toEqual([
      { decision: 'request_changes', comment: 'Split the plan' },
    ]);
  });

  it('sends a double click only once', async () => {
    const user = userEvent.setup();
    const { spy } = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([decision()]),
      'POST /api/messages/d1/answer': {},
    });
    await user.dblClick(await screen.findByRole('button', { name: 'Approve' }));
    expect(posts(spy, '/api/messages/d1/answer')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  });

  it('shows an answered decision as inactive with what and when', async () => {
    openThread([decision({ answer: { decision: 'approve' }, answeredAt: ANSWERED_AT })]);
    expect(await screen.findByText(/^Approved · \d\d:\d\d$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Request changes' })).toBeDisabled();
  });

  it('marks unanswered cards of a cancelled task inactive', async () => {
    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([decision()], { stage: 'Cancelled' }),
    });
    expect(await screen.findByText('Task cancelled')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  });

  it('answers a question with an option button', async () => {
    const user = userEvent.setup();
    const { spy } = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([
        msg({
          id: 'q1',
          kind: 'question',
          body: { taskId: 'T-12', question: 'Which framework?', options: ['React', 'Vue'] },
        }),
      ]),
      'POST /api/messages/q1/answer': {},
    });
    await user.click(await screen.findByRole('button', { name: 'Vue' }));
    expect(posts(spy, '/api/messages/q1/answer')).toEqual([{ text: 'Vue' }]);
    expect(await screen.findByText('Answer sent…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'React' })).not.toBeInTheDocument();
  });

  it('answers a question with free text', async () => {
    const user = userEvent.setup();
    const { spy } = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([
        msg({
          id: 'q1',
          kind: 'question',
          body: { taskId: 'T-12', question: 'Which framework?', options: [] },
        }),
      ]),
      'POST /api/messages/q1/answer': {},
    });
    await user.type(await screen.findByRole('textbox', { name: 'Your answer' }), 'Svelte');
    await user.click(screen.getByRole('button', { name: 'Answer' }));
    expect(posts(spy, '/api/messages/q1/answer')).toEqual([{ text: 'Svelte' }]);
  });

  describe('permission card', () => {
    const permission = (patch: Record<string, unknown> = {}) =>
      msg({
        id: 'p1',
        kind: 'permission',
        body: {
          permissionId: 'perm-1',
          requester: 'worker T-12',
          toolName: 'Bash',
          description: 'Run the build',
          input: { command: 'pnpm build' },
        },
        ...patch,
      });

    it('allows', async () => {
      const user = userEvent.setup();
      const { spy } = renderChat('/chat/th-1', {
        'GET /api/threads/th-1': detail([permission()]),
        'POST /api/permissions/perm-1': {},
      });
      expect(await screen.findByText('Permission request · worker T-12')).toBeInTheDocument();
      expect(screen.getByText(/pnpm build/)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Allow' }));
      expect(posts(spy, '/api/permissions/perm-1')).toEqual([{ decision: 'allow' }]);
      expect(screen.getByRole('button', { name: 'Deny' })).toBeDisabled();
    });

    it('denies', async () => {
      const user = userEvent.setup();
      const { spy } = renderChat('/chat/th-1', {
        'GET /api/threads/th-1': detail([permission()]),
        'POST /api/permissions/perm-1': {},
      });
      await user.click(await screen.findByRole('button', { name: 'Deny' }));
      expect(posts(spy, '/api/permissions/perm-1')).toEqual([{ decision: 'deny' }]);
    });

    it('shows the earlier decision once answered', async () => {
      openThread([permission({ answer: { decision: 'deny' }, answeredAt: ANSWERED_AT })]);
      expect(await screen.findByText(/^Denied · \d\d:\d\d$/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Allow' })).toBeDisabled();
    });
  });
});

describe('Graphite thread view', () => {
  beforeEach(() => window.localStorage.clear());

  const status = (stage: string, patch: Record<string, unknown> = {}) =>
    msg({
      kind: 'status',
      body: {
        taskId: 'T-12',
        stage,
        workerSessionId: 'ses-9',
        startedAt: null,
        steps: [{ label: 'implementing 3/5', state: 'active' }],
        checks: { used: 0, max: 3 },
        ciFixes: { used: 0, max: 3 },
        reviews: { used: 0, max: 3 },
        ...patch,
      },
    });

  it('opens the task console from the header, and disables it while the task has no session', async () => {
    const view = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([]),
      'GET /api/tasks/T-12': taskDetail({ id: 'T-12', workerSessionId: 'ses-1' }),
    });
    expect(await screen.findByRole('link', { name: 'Open console' })).toHaveAttribute(
      'href',
      '/sessions/ses-1',
    );
    view.unmount();

    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([]),
      'GET /api/tasks/T-12': taskDetail({ id: 'T-12', workerSessionId: null, runs: [] }),
    });
    expect(await screen.findByRole('button', { name: 'Open console' })).toBeDisabled();
  });

  it('falls back to the latest run session for the console', async () => {
    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([]),
      'GET /api/tasks/T-12': taskDetail({
        id: 'T-12',
        workerSessionId: null,
        runs: [
          run({ id: 'r1', sessionId: 'old', startedAt: '2026-10-26T09:00:00.000Z' }),
          run({ id: 'r2', sessionId: 'newest', startedAt: '2026-10-26T11:00:00.000Z' }),
        ],
      }),
    });
    expect(await screen.findByRole('link', { name: 'Open console' })).toHaveAttribute(
      'href',
      '/sessions/newest',
    );
  });

  it('toggles the task panel, remembers it, and has no panel control without a task', async () => {
    const user = userEvent.setup();
    const view = openThread([]);
    const toggle = await screen.findByRole('button', { name: 'Task panel' });
    expect(toggle).toHaveAttribute('aria-controls', 'task-panel-slot');
    const before = toggle.getAttribute('aria-expanded');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', before === 'true' ? 'false' : 'true');
    expect(window.localStorage.getItem('jarvis.taskPanel')).toBe(before === 'true' ? '0' : '1');
    view.unmount();

    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([], { taskId: null, stage: null }),
    });
    await screen.findByRole('log', { name: 'Messages' });
    expect(screen.queryByRole('button', { name: 'Task panel' })).toBeNull();
  });

  it('keeps the model selector in the composer, not the header', async () => {
    openThread([]);
    const select = await screen.findByRole('combobox', { name: 'Model' });
    expect(select.closest('header')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeInTheDocument();
  });

  it('hints that a message queues while the task worker is not running', async () => {
    openThread([]);
    expect(await screen.findByText(/worker is not running/)).toBeInTheDocument();
    // One hint inside the box (GR-22): the queue hint replaces the key hint.
    expect(screen.queryByText(/Shift\+Enter/)).not.toBeInTheDocument();
  });

  it('puts a labelled header above an unanswered card and none above an answered one', async () => {
    openThread([
      msg({
        id: 'd1',
        kind: 'decision',
        body: { taskId: 'T-12', summary: 'Ready', artifacts: [] },
      }),
    ]);
    const card = await screen.findByRole('article', { name: 'Decision for T-12' });
    expect(within(card).getByText(/Needs your decision/)).toBeInTheDocument();
    expect(within(card).getByText(/Spec Review/)).toBeInTheDocument();
  });

  it('has exactly one primary action on each waiting card', async () => {
    const view = openThread([
      msg({
        id: 'd1',
        kind: 'decision',
        body: { taskId: 'T-12', summary: 'Ready', artifacts: [] },
      }),
      msg({
        id: 'q1',
        kind: 'question',
        body: { taskId: 'T-12', question: 'Flag?', options: ['Yes', 'No'] },
      }),
      msg({
        id: 'p1',
        kind: 'permission',
        body: {
          permissionId: 'perm-1',
          requester: 'worker T-12',
          toolName: 'Bash',
          description: null,
          input: {},
        },
      }),
    ]);
    for (const name of ['Decision for T-12', 'Question for T-12', 'Permission request for Bash']) {
      const card = await screen.findByRole('article', { name });
      const primary = card.querySelectorAll('button[data-variant="primary"]');
      expect(primary, name).toHaveLength(1);
      expect(card.querySelectorAll('button[data-variant="outline"]').length, name).toBeGreaterThan(
        0,
      );
    }
    view.unmount();
  });

  it('shows no waiting line on an answered card', async () => {
    openThread([
      msg({
        id: 'd1',
        kind: 'decision',
        answer: { decision: 'approve' },
        answeredAt: ANSWERED_AT,
        body: { taskId: 'T-12', summary: 'Ready', artifacts: [] },
      }),
    ]);
    const card = await screen.findByRole('article', { name: 'Decision for T-12' });
    expect(within(card).queryByText(/Needs your/)).toBeNull();
  });

  it('describes the 7-segment bar in text for each state', async () => {
    openThread([status('Implementing')]);
    const bar = within(await screen.findByRole('list', { name: 'Task progress' }));
    expect(bar.getAllByRole('listitem')).toHaveLength(7);
    expect(bar.getByText('Impl').closest('li')).toHaveAttribute('aria-current', 'step');
    expect(bar.getByText('Impl').closest('li')).toHaveTextContent('(in progress)');
    expect(bar.getByText('Context').closest('li')).toHaveTextContent('(done)');
    expect(bar.getByText('PR').closest('li')).toHaveTextContent('(not started)');
  });

  it('lists the tasks.md checklist when the file exists', async () => {
    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([status('Implementing')]),
      'GET /api/tasks/T-12/artifacts/tasks.md': {
        name: 'tasks.md',
        exists: true,
        content: '- [x] Add route\n- [ ] Add test',
        updatedAt: AT,
      },
    });
    const list = within(await screen.findByRole('list', { name: 'Tasks checklist' }));
    expect(list.getAllByRole('listitem')).toHaveLength(2);
    expect(list.getByText(/Add route/)).toHaveTextContent('(done)');
    expect(list.getByText(/Add test/)).toHaveTextContent('(to do)');
  });

  it('shows the running command and stops the worker after confirmation', async () => {
    const user = userEvent.setup();
    const { spy } = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([status('Implementing')], {
        activeRun: {
          runId: 'r-1',
          role: 'worker',
          taskId: 'T-12',
          startedAt: new Date().toISOString(),
          note: null,
          tool: 'Bash pnpm test',
        },
      }),
      'POST /api/tasks/T-12/stop': { status: 204, body: null },
    });
    const card = await screen.findByRole('article', { name: 'Status of T-12' });
    expect(within(card).getByText('Bash pnpm test')).toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: 'Stop' }));
    expect(postCount(spy, '/api/tasks/T-12/stop')).toBe(0);
    await user.click(screen.getByRole('button', { name: 'Stop worker' }));
    expect(postCount(spy, '/api/tasks/T-12/stop')).toBe(1);
  });

  it('folds a finished dispatcher run into Worked for, keeping its last answer visible', async () => {
    const user = userEvent.setup();
    const at = (s: number) => new Date(Date.parse(AT) + s * 1000).toISOString();
    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([
        msg({ id: 'a', kind: 'jarvis', createdAt: at(5), body: { text: 'Looking at the repo' } }),
        msg({ id: 'b', kind: 'jarvis', createdAt: at(30), body: { text: 'All set' } }),
        msg({ id: 'c', kind: 'jarvis', createdAt: at(300), body: { text: 'Later reply' } }),
      ]),
      'GET /api/sessions/sess-1': {
        id: 'sess-1',
        role: 'dispatcher',
        taskId: null,
        threadId: 'th-1',
        model: 'sonnet',
        status: 'idle',
        provider: 'claude',
        providerSessionId: null,
        stalled: false,
        runs: [
          run({ id: 'r1', role: 'dispatcher', startedAt: at(0), endedAt: at(41), taskId: null }),
        ],
      },
    });
    const fold = await screen.findByRole('button', { name: /Worked for 41s/ });
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('All set')).toBeVisible();
    expect(screen.getByText('Later reply')).toBeVisible();
    expect(screen.getByText('Looking at the repo')).not.toBeVisible();
    await user.click(fold);
    expect(fold).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Looking at the repo')).toBeVisible();
  });
});

describe('Graphite thread view: edge cases', () => {
  beforeEach(() => window.localStorage.clear());

  const status = (stage: string) =>
    msg({
      kind: 'status',
      body: {
        taskId: 'T-12',
        stage,
        workerSessionId: 'ses-9',
        startedAt: null,
        steps: [],
        checks: { used: 0, max: 3 },
        ciFixes: { used: 0, max: 3 },
        reviews: { used: 0, max: 3 },
      },
    });
  const activeRun = (taskId = 'T-12') => ({
    runId: 'r-1',
    role: 'worker' as const,
    taskId,
    startedAt: new Date().toISOString(),
    note: null,
    tool: 'Bash pnpm test',
  });
  const tasksMd = (content: string) => ({
    'GET /api/tasks/T-12/artifacts/tasks.md': {
      name: 'tasks.md',
      exists: true,
      content,
      updatedAt: AT,
    },
  });

  it('shows no console button for a thread without a task', async () => {
    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([], { taskId: null, stage: null }),
    });
    await screen.findByRole('log', { name: 'Messages' });
    expect(screen.queryByRole('link', { name: 'Open console' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open console' })).toBeNull();
  });

  it('shows the repo, the PR link, the hold mark and the Archived mark in the header', async () => {
    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([], {
        repo: 'acme/shop',
        held: true,
        archived: true,
      }),
    });
    const header = within(await screen.findByRole('banner'));
    expect(header.getByText('acme/shop')).toHaveAttribute('title', 'acme/shop');
    expect(header.getByRole('link', { name: /PR #34/ })).toHaveAttribute(
      'href',
      'https://x.test/pr/34',
    );
    expect(header.getByText(/On hold/)).toBeInTheDocument();
    expect(header.getByText('Archived')).toBeInTheDocument();
  });

  it('shows neither mark on a plain thread', async () => {
    openThread([]);
    const header = within(await screen.findByRole('banner'));
    expect(header.queryByText(/On hold/)).toBeNull();
    expect(header.queryByText('Archived')).toBeNull();
  });

  it('marks both spec and plan current while waiting in Spec Review', async () => {
    openThread([status('Spec Review')]);
    const bar = within(await screen.findByRole('list', { name: 'Task progress' }));
    expect(bar.getByText('Context').closest('li')).toHaveTextContent('(done)');
    expect(bar.getByText('Spec').closest('li')).toHaveAttribute('aria-current', 'step');
    expect(bar.getByText('Plan').closest('li')).toHaveAttribute('aria-current', 'step');
    expect(bar.getByText('Impl').closest('li')).toHaveTextContent('(not started)');
  });

  it('marks no segment current for a blocked task', async () => {
    openThread([status('Blocked')]);
    const bar = within(await screen.findByRole('list', { name: 'Task progress' }));
    expect(bar.getAllByRole('listitem').filter((li) => li.hasAttribute('aria-current'))).toEqual(
      [],
    );
  });

  it('marks every segment done for a finished task', async () => {
    openThread([status('Done')]);
    const bar = within(await screen.findByRole('list', { name: 'Task progress' }));
    expect(bar.getAllByText('(done)', { exact: false })).toHaveLength(7);
  });

  it('hides the checklist when tasks.md has no checkbox lines', async () => {
    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([status('Implementing')]),
      ...tasksMd('# Tasks\n\nJust prose'),
    });
    await screen.findByRole('list', { name: 'Task progress' });
    expect(screen.queryByRole('list', { name: 'Tasks checklist' })).toBeNull();
  });

  it('hides the checklist when tasks.md does not exist yet', async () => {
    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([status('Implementing')]),
      'GET /api/tasks/T-12/artifacts/tasks.md': {
        name: 'tasks.md',
        exists: false,
        content: null,
        updatedAt: null,
      },
    });
    await screen.findByRole('list', { name: 'Task progress' });
    expect(screen.queryByRole('list', { name: 'Tasks checklist' })).toBeNull();
  });

  it('does not show the checklist before the task reaches Implementing', async () => {
    const { spy } = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([status('Spec Review')]),
      ...tasksMd('- [ ] Add route'),
    });
    await screen.findByRole('list', { name: 'Task progress' });
    expect(screen.queryByRole('list', { name: 'Tasks checklist' })).toBeNull();
    expect(spy.mock.calls.some(([url]) => String(url).includes('tasks.md'))).toBe(false);
  });

  it('does not stop the worker when the confirmation is cancelled', async () => {
    const user = userEvent.setup();
    const { spy } = renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([status('Implementing')], { activeRun: activeRun() }),
      'POST /api/tasks/T-12/stop': { status: 204, body: null },
    });
    const card = await screen.findByRole('article', { name: 'Status of T-12' });
    await user.click(within(card).getByRole('button', { name: 'Stop' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(postCount(spy, '/api/tasks/T-12/stop')).toBe(0);
  });

  it('has no Stop and no running command without an active run', async () => {
    openThread([status('Implementing')]);
    const card = await screen.findByRole('article', { name: 'Status of T-12' });
    expect(within(card).queryByRole('button', { name: 'Stop' })).toBeNull();
    expect(within(card).queryByText('Bash pnpm test')).toBeNull();
  });

  it("has no Stop for another task's active run", async () => {
    openThread([status('Implementing')], { activeRun: activeRun('T-99') });
    const card = await screen.findByRole('article', { name: 'Status of T-12' });
    expect(within(card).queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it("links the status card's Console to the worker session", async () => {
    openThread([status('Implementing')]);
    const card = await screen.findByRole('article', { name: 'Status of T-12' });
    expect(within(card).getByRole('link', { name: 'Console' })).toHaveAttribute(
      'href',
      '/sessions/ses-9',
    );
  });

  it('puts the waiting line on question and permission cards too', async () => {
    openThread([
      msg({
        id: 'q1',
        kind: 'question',
        body: { taskId: 'T-12', question: 'Which framework?', options: ['React'] },
      }),
      msg({
        id: 'p1',
        kind: 'permission',
        body: {
          permissionId: 'perm-1',
          requester: 'worker T-12',
          toolName: 'Bash',
          description: 'Run the build',
          input: {},
        },
      }),
    ]);
    await screen.findByText('Which framework?');
    expect(screen.getByText(/Needs your answer/)).toBeInTheDocument();
    expect(screen.getByText(/Needs your permission/)).toBeInTheDocument();
  });

  it('shows a jump pill while a waiting card is out of view and focuses its first control on click', async () => {
    const callbacks: IntersectionObserverCallback[] = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback) {
          callbacks.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    const user = userEvent.setup();
    openThread([
      msg({
        id: 'q1',
        kind: 'question',
        body: { taskId: 'T-12', question: 'Which framework?', options: ['React'] },
      }),
    ]);
    const card = await screen.findByRole('article', { name: 'Question for T-12' });
    expect(screen.queryByRole('button', { name: /Waiting for your answer/ })).toBeNull();
    act(() => {
      for (const callback of callbacks) {
        callback(
          [
            {
              target: card,
              isIntersecting: false,
              boundingClientRect: { top: 900 },
              rootBounds: { top: 0 },
            } as unknown as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      }
    });
    const pill = await screen.findByRole('button', { name: /Waiting for your answer/ });
    expect(pill).toHaveTextContent('↓');
    await user.click(pill);
    expect(screen.getByRole('button', { name: 'React' })).toHaveFocus();
    act(() => {
      for (const callback of callbacks) {
        callback(
          [
            {
              target: card,
              isIntersecting: false,
              boundingClientRect: { top: -400 },
              rootBounds: { top: 0 },
            } as unknown as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      }
    });
    expect(screen.getByRole('button', { name: /Waiting for your answer/ })).toHaveTextContent('↑');
    act(() => {
      for (const callback of callbacks) {
        callback(
          [
            {
              target: card,
              isIntersecting: true,
              boundingClientRect: { top: 100 },
              rootBounds: { top: 0 },
            } as unknown as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      }
    });
    expect(screen.queryByRole('button', { name: /Waiting for your answer/ })).toBeNull();
  });

  it('keeps the composer labelled and the send button named Send, enabled only with text', async () => {
    const user = userEvent.setup();
    openThread([]);
    const box = await screen.findByRole('textbox', { name: 'Message' });
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeDisabled();
    await user.type(box, 'hi');
    expect(send).toBeEnabled();
  });

  it('disables the model selector with the engine offline', async () => {
    renderChat('/chat/th-1', { 'GET /api/threads/th-1': detail([]) }, { live: false });
    expect(await screen.findByRole('combobox', { name: 'Model' })).toBeDisabled();
  });

  it.each([
    ['a running codex task', { provider: 'codex' as const, taskProvider: 'codex' as const }],
    ['a finished agy task', { stage: 'Done' as const, taskProvider: 'agy' as const }],
  ])('offers no claude model for %s', async (_name, patch) => {
    renderChat('/chat/th-1', { 'GET /api/threads/th-1': detail([], patch) });
    await screen.findByRole('textbox', { name: 'Message' });
    expect(screen.queryByRole('combobox', { name: 'Model' })).toBeNull();
  });

  it.each([
    ['a task whose worker is running', { working: true }],
    ['a finished task', { stage: 'Done' as const }],
    ['a thread without a task', { taskId: null, stage: null }],
  ])('shows no queue hint for %s', async (_name, patch) => {
    renderChat('/chat/th-1', { 'GET /api/threads/th-1': detail([], patch) });
    await screen.findByRole('textbox', { name: 'Message' });
    expect(screen.queryByText(/worker is not running/)).toBeNull();
  });
});

describe('model versions', () => {
  const MODELS = [
    { alias: 'fable', resolvedId: 'claude-fable-5-2', label: 'Fable 5.2' },
    { alias: 'opus', resolvedId: 'claude-opus-5-5', label: 'Opus 5.5' },
    { alias: 'sonnet', resolvedId: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { alias: 'haiku', resolvedId: null, label: 'Haiku' },
  ];

  it('labels the selector options with the resolved versions and falls back to the alias', async () => {
    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([], { model: 'opus' }),
      'GET /api/models': MODELS,
    });
    const select = await screen.findByRole('combobox', { name: 'Model' });
    expect(await within(select).findByRole('option', { name: 'Opus 5.5' })).toBeInTheDocument();
    expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Fable 5.2', 'Opus 5.5', 'Sonnet 5.5', 'Haiku']);
    expect(select).toHaveValue('opus');
  });

  it('shows the default model with its version', async () => {
    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([], { model: null }),
      'GET /api/models': MODELS,
      'GET /api/config': {
        valid: true,
        path: '/home/me/.jarvis/jarvis.config.json',
        loadedAt: AT,
        config: JarvisConfigSchema.parse({ repo: { path: '/work/repo' } }),
        usage: { ...usage(), byRole: { dispatcher: 0, worker: 0 }, byTask: [] },
        repository: { checkCommands: [], devCommand: null, warning: null },
        profile: {
          soul: { path: '/home/me/.jarvis/SOUL.md', content: null, modifiedAt: null },
          user: { path: '/home/me/.jarvis/USER.md', content: null, modifiedAt: null },
        },
      } satisfies ConfigDto,
    });
    expect(await screen.findByRole('option', { name: 'Sonnet 5.5 (default)' })).toBeInTheDocument();
  });
});

describe('owner message footer', () => {
  it('shows Queued with a named Send now beside it, in one footer row', async () => {
    renderChat('/chat/th-1', {
      'GET /api/threads/th-1': detail([
        msg({
          id: 'w',
          taskId: 'T-12',
          kind: 'owner',
          body: { text: 'hold on', delivery: 'queued', source: 'owner' },
        }),
      ]),
    });
    const queued = await screen.findByText('Queued');
    const send = screen.getByRole('button', { name: 'Send now' });
    expect(queued.parentElement).toBe(send.parentElement);
    expect(send).toHaveTextContent('Send now');
  });

  it('shows Queued without Send now when no task waits', async () => {
    openThread([
      msg({ id: 'q', kind: 'owner', body: { text: 'hi', delivery: 'queued', source: 'owner' } }),
    ]);
    expect(await screen.findByText('Queued')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send now' })).not.toBeInTheDocument();
  });
});

describe('answered question card', () => {
  const question = (answer: { text: string } | null) =>
    msg({
      id: 'q1',
      kind: 'question',
      answer,
      answeredAt: answer ? ANSWERED_AT : null,
      body: { taskId: 'T-12', question: 'Which framework?', options: ['React', 'Vue', 'Svelte'] },
    });

  it('shows the chosen option highlighted, with the others quiet and no buttons', async () => {
    openThread([question({ text: 'Vue' })]);
    const card = await screen.findByRole('article', { name: 'Question for T-12' });
    expect(within(card).getByText(/^Answered · /)).toBeInTheDocument();
    expect(within(card).getByText('Vue')).toBeInTheDocument();
    expect(within(card).queryByRole('button')).not.toBeInTheDocument();
    expect(within(card).getByText('Other options (2)')).toBeInTheDocument();
    expect(within(card).queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('shows a free-text answer without an options list', async () => {
    openThread([
      msg({
        id: 'q2',
        kind: 'question',
        answer: { text: 'Solid' },
        answeredAt: ANSWERED_AT,
        body: { taskId: 'T-12', question: 'Which?', options: [] },
      }),
    ]);
    const card = await screen.findByRole('article', { name: 'Question for T-12' });
    expect(within(card).getByText('Solid')).toBeInTheDocument();
    expect(within(card).queryByText(/Other options/)).not.toBeInTheDocument();
  });
});

describe('system error lines', () => {
  it('marks a failure notice as an error with an icon and a word, not colour alone', async () => {
    openThread([
      msg({ id: 'e', kind: 'system', body: { text: 'Could not start the run: no repo' } }),
    ]);
    const line = await screen.findByRole('article', { name: 'System' });
    expect(within(line).getByRole('img', { name: 'Error' })).toBeInTheDocument();
    expect(line).toHaveTextContent('Could not start the run: no repo');
  });

  it('leaves an ordinary system line plain', async () => {
    openThread([msg({ id: 'n', kind: 'system', body: { text: 'Queued — waiting for a slot' } })]);
    const line = await screen.findByRole('article', { name: 'System' });
    expect(within(line).queryByRole('img', { name: 'Error' })).not.toBeInTheDocument();
  });

  it('shows identical consecutive failure lines once, with a count', async () => {
    openThread(
      ['a', 'b', 'c'].map((id) =>
        msg({ id, kind: 'system', body: { text: 'Could not start the run: no repo' } }),
      ),
    );
    const line = await screen.findByRole('article', { name: 'System' });
    expect(line).toHaveTextContent('Could not start the run: no repo');
    expect(within(line).getByText('×3')).toBeInTheDocument();
    expect(within(line).getByRole('img', { name: 'Error' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /system updates/ })).not.toBeInTheDocument();
  });

  it('counts errors on a collapsed group', async () => {
    openThread([
      msg({ id: 'a', kind: 'system', body: { text: 'first' } }),
      msg({ id: 'b', kind: 'system', body: { text: 'Could not start the run: x' } }),
    ]);
    expect(
      await screen.findByRole('button', { name: /2 system updates.*1 error/ }),
    ).toBeInTheDocument();
  });
});
