import { JarvisConfigSchema, type ReviewerAnswer } from '@jarvis/shared';
import { describe, expect, it } from 'vitest';
import type { ModelRequest, ModelResult, ProviderBlock } from '../ports/model-provider.js';
import { buildTestApp } from '../testing/build-test-app.js';

const TEXT = { title: 'Add /health', body: '## What\nA route.' };
const tokens = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 };

const must = {
  severity: 'must',
  category: 'logic',
  file: 'a.ts',
  startLine: 1,
  endLine: 2,
  description: 'off by one',
} as const;

const ok = (answer: Partial<ReviewerAnswer> = {}): ModelResult => ({
  status: 'ok',
  output: { findings: [], conclusions: [], ...answer },
  tokens,
});

/** `answers` are consumed in call order; a round asks `spec` first, then `bugs`. */
async function setup(answers: ModelResult[], { configured = true } = {}) {
  const requests: ModelRequest[] = [];
  const app = buildTestApp({
    providers: {
      claude: {
        run: async (request) => {
          requests.push(request);
          return answers.shift() ?? ok();
        },
      },
    },
  });
  if (configured) {
    const review = JarvisConfigSchema.shape.review.parse({ bugs: { model: 'sonnet' } });
    app.config.set({ ...app.config.current(), review });
  }
  const { task, thread } = await app.seed.task({ stage: 'Reviewing' });
  return { app, task, thread, requests, worker: app.identity.worker(task) };
}

describe('run_review', () => {
  it('does nothing without a review section, and open_pr is as before', async () => {
    const { app, worker, requests } = await setup([], { configured: false });

    expect(await app.runReview.execute(worker)).toMatchObject({ reason: 'not_configured' });
    expect(await app.openPr.execute(worker, TEXT)).toMatchObject({ ok: true });
    expect(requests).toEqual([]);
  });

  it('asks both roles with their focus and model, and gates open_pr on a pass', async () => {
    const answers = [ok(), ok({ findings: [must] })];
    const { app, worker, requests } = await setup(answers);

    expect(await app.openPr.execute(worker, TEXT)).toMatchObject({ reason: 'review_required' });
    expect(await app.runReview.execute(worker)).toMatchObject({
      complete: true,
      verdict: 'fail',
      findings: [{ id: 'F-1', role: 'bugs', status: 'open' }],
    });
    expect(requests.map((r) => r.model)).toEqual(['opus', 'sonnet']);
    expect(requests[0]?.prompt).toContain('business logic');
    expect(requests[1]?.prompt).toContain('edge cases');
    expect(await app.openPr.execute(worker, TEXT)).toMatchObject({ reason: 'review_required' });

    // Round 2 on the same task.
    const fixed = ok({ conclusions: [{ id: 'F-1', conclusion: 'fixed', duplicateOf: null }] });
    answers.push(fixed, fixed);
    expect(await app.runReview.execute(worker)).toMatchObject({
      round: 2,
      verdict: 'pass',
      findings: [{ id: 'F-1', status: 'fixed' }],
    });
    expect(await app.uow.run((tx) => tx.runs.tokensSince('1970-01-01T00:00:00.000Z'))).toBe(60);
    expect(await app.openPr.execute(worker, TEXT)).toMatchObject({ ok: true });
  });

  it('opens the pull request with the open musts once the rounds are used up', async () => {
    const again = ok({
      conclusions: [{ id: 'F-1', conclusion: 'still_present', duplicateOf: null }],
    });
    const { app, worker } = await setup([
      ok(),
      ok({ findings: [must] }),
      again,
      again,
      again,
      again,
    ]);

    await app.runReview.execute(worker);
    await app.runReview.execute(worker);
    expect(await app.runReview.execute(worker)).toMatchObject({ round: 3, roundsLeft: 0 });
    expect(await app.runReview.execute(worker)).toMatchObject({ reason: 'rounds_exhausted' });

    expect(await app.openPr.execute(worker, TEXT)).toMatchObject({ ok: true });
    expect(app.codeHost.pullRequests[0]?.input.body).toContain('- F-1 `a.ts:1` — off by one');
  });

  it.each(['not_logged_in', 'quota', 'malformed', 'timeout', 'unavailable'] as const)(
    'does not count a round with a reviewer that answers %s',
    async (status) => {
      const failed: ModelResult = { status, detail: 'why', tokens: null };
      const retried = status !== 'not_logged_in' && status !== 'quota';
      const { app, task, thread, worker, requests } = await setup([failed, ok(), failed]);

      expect(await app.runReview.execute(worker)).toMatchObject({
        complete: false,
        verdict: null,
        roundsLeft: 3,
        failures: [{ role: 'spec', reason: status }],
      });
      expect(requests).toHaveLength(retried ? 3 : 2);
      expect(app.db.tables.reviewRounds).toMatchObject([{ taskId: task.id, status: 'incomplete' }]);
      const notices = app.messagesOf(thread.id).filter((m) => m.kind === 'system');
      expect(notices).toHaveLength(retried ? 0 : 1);
      expect(await app.openPr.execute(worker, TEXT)).toMatchObject({ reason: 'review_required' });
    },
  );

  it('asks once more when conclusions are missing, and says why', async () => {
    const answered = ok({
      conclusions: [{ id: 'F-1', conclusion: 'still_present', duplicateOf: null }],
    });
    const answers = [ok(), ok({ findings: [must] })];
    const { app, worker, requests } = await setup(answers);
    await app.runReview.execute(worker);
    requests.length = 0;
    answers.push(ok(), answered, answered);

    expect(await app.runReview.execute(worker)).toMatchObject({ complete: true, round: 2 });
    expect(requests[2]?.prompt).toContain('no conclusion for F-1');
  });
});

describe('run_review with a provider that cannot run', () => {
  async function withCodex(block: ProviderBlock | null) {
    const requests: ModelRequest[] = [];
    const adapter = {
      run: async (request: ModelRequest) => {
        requests.push(request);
        return ok();
      },
    };
    const codex = { current: block };
    const app = buildTestApp({
      providers: { claude: adapter, codex: { ...adapter, checkQuota: async () => codex.current } },
    });
    const review = JarvisConfigSchema.shape.review.parse({ bugs: { provider: 'codex' } });
    app.config.set({ ...app.config.current(), review });
    const { task, thread } = await app.seed.task({ stage: 'Reviewing' });
    return { app, thread, requests, codex, worker: app.identity.worker(task) };
  }

  it('starts neither reviewer on a used up limit, tells the owner once and holds open_pr', async () => {
    const resetsAt = '2027-01-20T00:00:00.000Z';
    const { app, thread, requests, worker } = await withCodex({
      status: 'quota',
      detail: 'the codex usage limit is used up',
      resetsAt,
    });

    for (let i = 0; i < 2; i += 1) {
      expect(await app.runReview.execute(worker)).toMatchObject({
        complete: false,
        verdict: null,
        roundsLeft: 3,
        failures: [
          { role: 'spec', reason: 'unavailable' },
          { role: 'bugs', reason: 'quota', resetsAt },
        ],
      });
    }
    expect(requests).toEqual([]);
    const notices = app.messagesOf(thread.id).filter((m) => m.kind === 'system');
    expect(notices).toHaveLength(1);
    expect(await app.openPr.execute(worker, TEXT)).toMatchObject({
      reason: 'review_required',
      detail: expect.stringContaining('ask_owner'),
    });
  });

  it('tells the owner once when both slots are codex and neither is logged in', async () => {
    const { app, thread, worker } = await withCodex({
      status: 'not_logged_in',
      detail: 'no login',
    });
    const review = JarvisConfigSchema.shape.review.parse({
      spec: { provider: 'codex' },
      bugs: { provider: 'codex' },
    });
    app.config.set({ ...app.config.current(), review });

    await app.runReview.execute(worker);
    await app.runReview.execute(worker);

    expect(app.messagesOf(thread.id).filter((m) => m.kind === 'system')).toHaveLength(1);
  });

  it('runs both once the block is gone, codex with its own default model', async () => {
    const { app, requests, worker } = await withCodex(null);

    expect(await app.runReview.execute(worker)).toMatchObject({ verdict: 'pass' });
    expect(requests.map((r) => r.model)).toEqual(['opus', undefined]);
  });
});
