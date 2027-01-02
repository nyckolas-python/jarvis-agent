import type { ProviderLimitsDto } from '@jarvis/shared';
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { usage } from '../test/fixtures';
import { renderWithProviders } from '../test/renderWithProviders';
import { SubscriptionMeter } from './SubscriptionMeter';

const NOW = new Date('2026-12-01T10:00:00.000Z');
const LATER = '2026-12-06T21:00:00.000Z';
const quota = (over: Partial<ProviderLimitsDto> = {}): ProviderLimitsDto => ({
  provider: 'claude',
  group: 'subscription',
  state: 'ok',
  reason: null,
  observedAt: '2026-12-01T09:59:00.000Z',
  windows: [
    {
      window: 'five_hour',
      utilization: 0.45,
      resetsAt: '2026-12-01T18:30:00.000Z',
      observedAt: null,
    },
    { window: 'seven_day', utilization: 1, resetsAt: LATER, observedAt: null },
  ],
  ...over,
});
const show = (limits: ProviderLimitsDto[], plan: 'max' | 'ultra' | null = null) =>
  renderWithProviders(<SubscriptionMeter limits={limits} plan={plan} usage={usage()} now={NOW} />);
const group = (name: string) => within(screen.getByRole('group', { name: `${name} limits` }));

describe('SubscriptionMeter', () => {
  it('shows every quota with its windows and links to /usage', () => {
    show(
      [
        quota(),
        quota({
          provider: 'codex',
          windows: [{ window: 'thirty_day', utilization: 0.2, resetsAt: LATER, observedAt: null }],
        }),
        quota({ provider: 'agy', group: 'gemini' }),
        quota({ provider: 'agy', group: 'claude_gpt' }),
      ],
      'max',
    );
    expect(screen.getByText('Claude · Max')).toBeInTheDocument();
    expect(group('Codex').getByText('30 days 20%')).toBeInTheDocument();
    expect(group('Agy · Gemini').getByText('5h 45%')).toBeInTheDocument();
    expect(group('Agy · Claude & GPT').getByText('Week 100%')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Claude 5-hour limit used' })).toHaveAttribute(
      'aria-valuenow',
      '45',
    );
    expect(screen.getByRole('link')).toHaveAttribute('href', '/usage');
    expect(screen.getByText(/Jarvis today 3\.2M \/ 20M/)).toBeInTheDocument();
  });

  it('says when an exhausted window resets, with the date', () => {
    show([quota()]);
    expect(group('Claude').getByText('Week 100%').parentElement).toHaveTextContent(
      /resets Dec \d, \d{2}:\d{2}/,
    );
  });

  it('shows unknown, never 0%, for a window that reset or was never observed', () => {
    show([
      quota({
        observedAt: null,
        windows: [
          {
            window: 'five_hour',
            utilization: 0.9,
            resetsAt: '2026-12-01T09:00:00.000Z',
            observedAt: null,
          },
          { window: 'seven_day', utilization: null, resetsAt: null, observedAt: null },
        ],
      }),
    ]);
    expect(group('Claude').getByText('5h unknown')).toBeInTheDocument();
    expect(group('Claude').getByText('Week unknown')).toBeInTheDocument();
    expect(group('Claude').getAllByText('seen never')).toHaveLength(2);
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('shows a failed read as unknown with the last observation', () => {
    show([
      quota({
        state: 'failed',
        reason: 'The last read of the limits failed',
        windows: [
          {
            window: 'five_hour',
            utilization: 0.4,
            resetsAt: LATER,
            observedAt: '2026-12-01T09:59:00.000Z',
          },
        ],
      }),
    ]);
    expect(group('Claude').getByText('5h unknown')).toBeInTheDocument();
    expect(group('Claude').getByText(/^seen Dec 1/)).toBeInTheDocument();
    expect(group('Claude').getByText(/read of the limits failed/)).toBeInTheDocument();
  });

  it('shows why a provider is unavailable instead of percentages', () => {
    show([quota({ provider: 'codex', state: 'unavailable', reason: 'Codex is not logged in' })]);
    expect(group('Codex').getByText('Codex is not logged in')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('shows only the weekly window for an Ultra plan without a 5-hour report', () => {
    show(
      [
        quota({
          windows: [{ window: 'five_hour', utilization: null, resetsAt: null, observedAt: null }],
        }),
      ],
      'ultra',
    );
    expect(screen.queryByText('5h unknown')).not.toBeInTheDocument();
  });
});
