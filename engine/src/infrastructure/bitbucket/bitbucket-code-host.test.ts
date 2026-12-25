import { describe, expect, it } from 'vitest';
import { diffPullRequest } from '../../domain/index.js';
import { BitbucketCodeHost } from './bitbucket-code-host.js';

const API = 'https://api.bitbucket.org/2.0';
const REPO = { owner: 'acme', name: 'widgets', host: 'bitbucket' } as const;
const BASE = `${API}/repositories/acme/widgets`;
const SHA = 'a'.repeat(40);
const PIPE_URL = 'https://bitbucket.org/acme/widgets/addon/pipelines/home#!/results/7';

interface Call {
  method: string;
  url: string;
  authorization: string;
  body: unknown;
}

/** Routes are `METHOD url-without-query`; a function answers with what it returns at call time. */
function fake(routes: Record<string, unknown>, email?: string) {
  const calls: Call[] = [];
  const fetchImpl = ((input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({
      method,
      url,
      authorization: (init.headers as Record<string, string>)['authorization'] ?? '',
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    });
    let answer = routes[`${method} ${url.split('?')[0]!}`];
    if (typeof answer === 'function') answer = (answer as () => unknown)();
    if (answer === undefined) answer = new Response('not found', { status: 404 });
    return Promise.resolve(
      answer instanceof Response ? answer.clone() : new Response(JSON.stringify(answer)),
    );
  }) as typeof fetch;
  const host = new BitbucketCodeHost(
    { token: 'tok-secret-123', ...(email === undefined ? {} : { email }) },
    fetchImpl,
  );
  return { host, calls };
}

const pr = (extra: object = {}) => ({
  id: 5,
  state: 'OPEN',
  links: { html: { href: 'https://bitbucket.org/acme/widgets/pull-requests/5' } },
  source: {
    branch: { name: 'jarvis/T-1' },
    commit: { hash: SHA.slice(0, 12) },
    repository: { full_name: 'acme/widgets' },
  },
  ...extra,
});

const status = (key: string, state: string, url = 'https://ci.example.com/1') => ({
  key,
  name: key,
  state,
  url,
  updated_on: '2026-01-01',
});

const statusRoute = `GET ${BASE}/commit/${SHA}/statuses`;
const input = { head: 'jarvis/T-1', base: 'main', title: 'feat: x', body: 'b' };

describe('BitbucketCodeHost pull requests (AC3)', () => {
  it('creates a draft', async () => {
    const { host, calls } = fake({
      [`GET ${BASE}/pullrequests`]: { values: [] },
      [`POST ${BASE}/pullrequests`]: pr(),
    });
    await expect(host.createPullRequest(input, REPO)).resolves.toMatchObject({
      ok: true,
      number: 5,
      created: true,
    });
    expect(calls.at(-1)).toMatchObject({
      authorization: 'Bearer tok-secret-123',
      body: {
        draft: true,
        source: { branch: { name: 'jarvis/T-1' } },
        destination: { branch: { name: 'main' } },
      },
    });
  });

  it('returns the open pull request of the branch instead of a second one', async () => {
    const { host, calls } = fake({ [`GET ${BASE}/pullrequests`]: { values: [pr()] } });
    await expect(host.createPullRequest(input, REPO)).resolves.toMatchObject({ created: false });
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('answers a refusal as a value, without the token', async () => {
    const { host } = fake({
      [`GET ${BASE}/pullrequests`]: new Response('bad tok-secret-123', { status: 403 }),
    });
    const result = await host.createPullRequest(input, REPO);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('tok-secret-123');
    expect(JSON.stringify(result)).toContain('403');
  });

  it('sends an API token with its email as Basic', async () => {
    const { host, calls } = fake({ [`GET ${API}/user`]: { uuid: '{bot}' } }, 'bot@example.com');
    await expect(host.botLogin()).resolves.toBe('{bot}');
    expect(calls[0]!.authorization).toBe(
      `Basic ${Buffer.from('bot@example.com:tok-secret-123').toString('base64')}`,
    );
  });

  it('has an empty bot login when the token is no user', async () => {
    const { host } = fake({ [`GET ${API}/user`]: new Response('', { status: 401 }) });
    await expect(host.botLogin()).resolves.toBe('');
  });
});

describe('BitbucketCodeHost snapshot (AC4, AC7)', () => {
  const routes = {
    [`GET ${BASE}/pullrequests/5`]: pr({
      participants: [
        { user: { uuid: '{alice}' }, state: 'approved' },
        { user: { uuid: '{bob}' }, state: null },
      ],
    }),
    [`GET ${BASE}/commit/${SHA.slice(0, 12)}`]: { hash: SHA },
    [statusRoute]: {
      values: ['SUCCESSFUL', 'FAILED', 'STOPPED', 'INPROGRESS'].map((s) => status(s, s)),
    },
    [`GET ${BASE}/pullrequests/5/comments`]: {
      values: [
        { id: 1, user: { uuid: '{alice}' }, content: { raw: 'fix it' } },
        { id: 2, user: { uuid: '{alice}' }, content: { raw: 'gone' }, deleted: true },
        { id: 3, user: { uuid: '{alice}' }, content: { raw: 'draft' }, pending: true },
        { id: 4, user: { uuid: '{stranger}' }, content: { raw: 'hi' } },
        { id: 5, user: { uuid: '{bot}' }, content: { raw: 'mine' } },
      ],
    },
  };

  it('reports the full head and maps the statuses', async () => {
    const snapshot = await fake(routes).host.snapshot(5, REPO);
    expect(snapshot.headSha).toBe(SHA);
    expect(snapshot.checks.map((c) => [c.status, c.conclusion])).toEqual([
      ['completed', 'success'],
      ['completed', 'failure'],
      ['completed', 'cancelled'],
      ['in_progress', null],
    ]);
  });

  it('keeps two checks of one name apart', async () => {
    const { host } = fake({
      ...routes,
      [statusRoute]: {
        values: [status('a', 'FAILED'), { ...status('b', 'SUCCESSFUL'), name: 'a' }],
      },
    });
    const names = (await host.snapshot(5, REPO)).checks.map((c) => c.name);
    expect(new Set(names).size).toBe(2);
  });

  it('reports a listed account once and nobody else', async () => {
    const snapshot = await fake(routes).host.snapshot(5, REPO);
    const context = { botLogin: '{bot}', reviewers: ['{alice}'] };
    const empty = { headSha: SHA, checks: [], reviews: [], seenCommentIds: [] };
    const first = diffPullRequest(empty, snapshot, context);
    expect(first.changes.filter((c) => c.type !== 'ci_completed')).toEqual([
      expect.objectContaining({ type: 'review', reviewer: '{alice}', state: 'approved' }),
      expect.objectContaining({ type: 'comment', commentId: 'bb:1' }),
    ]);
    expect(diffPullRequest(first.next, snapshot, context).changes).toEqual([]);
  });
});

describe('BitbucketCodeHost Pipelines (AC5, AC6, AC10)', () => {
  const target = { type: 'pipeline_ref_target', ref_name: 'jarvis/T-1', commit: { hash: SHA } };
  const routes = {
    [statusRoute]: {
      values: [status('pipe', 'FAILED', PIPE_URL), status('other', 'FAILED')],
    },
    [`GET ${BASE}/pipelines`]: { values: [{ uuid: '{p}', build_number: 7, target }] },
    [`GET ${BASE}/pipelines/%7Bp%7D/steps/`]: {
      values: [
        { uuid: '{ok}', state: { result: { name: 'SUCCESSFUL' } } },
        { uuid: '{bad}', state: { result: { name: 'FAILED' } } },
      ],
    },
    [`GET ${BASE}/pipelines/%7Bp%7D/steps/%7Bbad%7D/log`]: new Response('one\nboom\n'),
    [`POST ${BASE}/pipelines`]: {},
  };

  it('gives the failed step log for Pipelines only', async () => {
    const logs = await fake(routes).host.failedCheckLogs(5, SHA, REPO);
    expect(logs.map((l) => [l.name, l.logTail])).toEqual([
      ['pipe', 'one\nboom'],
      ['other', null],
    ]);
  });

  it('re-runs the Pipelines target once and leaves other CI alone', async () => {
    const { host, calls } = fake(routes);
    await host.rerunFailedChecks(5, SHA, REPO);
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([{ target }]);
  });

  it('counts bitbucket-pipelines.yml on the base branch as CI', async () => {
    const branch = { [`GET ${BASE}/refs/branches/main`]: { target: { hash: SHA } } };
    const withFile = fake({ ...branch, [`GET ${BASE}/src/${SHA}/bitbucket-pipelines.yml`]: {} });
    await expect(withFile.host.hasCiWorkflow('main', REPO)).resolves.toBe(true);
    await expect(fake(branch).host.hasCiWorkflow('main', REPO)).resolves.toBe(false);
  });
});

describe('BitbucketCodeHost comments (AC8)', () => {
  it('posts and edits on the pull request comment API', async () => {
    const comment = { id: 9, links: { html: { href: 'u' } } };
    const { host, calls } = fake({
      [`POST ${BASE}/pullrequests/5/comments`]: comment,
      [`PUT ${BASE}/pullrequests/5/comments/9`]: comment,
    });
    await expect(host.postComment(5, 'a', REPO)).resolves.toEqual({ ok: true, id: 9, url: 'u' });
    await expect(host.editComment(5, 9, 'b', REPO)).resolves.toEqual({ ok: true, id: 9, url: 'u' });
    expect(calls[1]!.body).toEqual({ content: { raw: 'b' } });
    await expect(host.uploadAttachment()).resolves.toMatchObject({ ok: false });
  });
});
