import { describe, expect, it } from 'vitest';
import { LimitsPoller, limitsDto, POLL_FAILED, QUOTAS } from './provider-limits.js';

const ok = { state: 'ok' as const, reason: null };

function poller(refresh: () => Promise<void>, unavailable: string | null = null) {
  let now = Date.parse('2027-01-02T10:00:00.000Z');
  let reads = 0;
  let changes = 0;
  let probes = 0;
  const source = {
    unavailable: async () => {
      probes += 1;
      return unavailable;
    },
    refresh: () => {
      reads += 1;
      return refresh();
    },
  };
  const subject = new LimitsPoller({
    sources: { codex: source, agy: source },
    clock: { now: () => new Date(now).toISOString() },
    changed: () => void (changes += 1),
  });
  return {
    subject,
    later: (minutes: number) => void (now += minutes * 60_000),
    reads: () => reads,
    changes: () => changes,
    probes: () => probes,
  };
}

describe('LimitsPoller', () => {
  it('reads stale limits once in five minutes and says when they changed', async () => {
    const p = poller(async () => {});
    await p.subject.check('agy', null);
    await p.subject.settled();
    await p.subject.check('agy', null);
    expect([p.reads(), p.changes()]).toEqual([1, 1]);
    p.later(5);
    await p.subject.check('agy', null);
    await p.subject.settled();
    expect(p.reads()).toBe(2);
  });

  it('leaves fresh limits alone', async () => {
    const p = poller(async () => {});
    await p.subject.check('codex', '2027-01-02T09:59:00.000Z');
    await p.subject.settled();
    expect(p.reads()).toBe(0);
  });

  it('remembers a failed read until newer limits arrive', async () => {
    const p = poller(async () => Promise.reject(new Error('no')));
    await p.subject.check('agy', null);
    await p.subject.settled();
    expect(await p.subject.check('agy', null)).toEqual({ state: 'failed', reason: POLL_FAILED });
    expect(await p.subject.check('agy', '2027-01-02T10:00:30.000Z')).toEqual(ok);
  });

  it('does not read a provider that cannot be used', async () => {
    const p = poller(async () => {}, 'Codex is not logged in');
    await p.subject.check('codex', null);
    await p.subject.settled();
    expect(await p.subject.check('codex', null)).toEqual({
      state: 'unavailable',
      reason: 'Codex is not logged in',
    });
    expect(p.reads()).toBe(0);
    await p.subject.settled();
    expect(p.probes()).toBe(1);
  });
});

describe('limitsDto', () => {
  const codex = QUOTAS[1];
  const window = { utilization: 0.4, resetsAt: '2027-02-01T00:00:00.000Z', status: 'allowed' };

  it('lists the expected windows of a quota nothing has reported', () => {
    expect(limitsDto(codex, null, ok).windows).toEqual([
      { window: 'thirty_day', utilization: null, resetsAt: null, observedAt: null },
    ]);
  });

  it('shows the windows codex named', () => {
    const stored = { fiveHour: null, sevenDay: window, observedAt: '2027-01-02T10:00:00.000Z' };
    expect(limitsDto(codex, stored, ok).windows.map((w) => w.window)).toEqual(['seven_day']);
  });
});
