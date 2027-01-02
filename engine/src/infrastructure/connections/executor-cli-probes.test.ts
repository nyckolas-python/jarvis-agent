import { describe, expect, it, vi } from 'vitest';
import type { VersionReply } from '../sandbox/version.js';
import { agyCliProbe, codexCliProbe } from './executor-cli-probes.js';

const installed = async (): Promise<VersionReply> => ({ status: 'ok', version: '1.2.3' });
const codex = (account: unknown, over: { loggedIn?: boolean; unavailable?: string } = {}) =>
  codexCliProbe({
    version: installed,
    unavailable: async () => over.unavailable ?? null,
    hasLogin: async () => over.loggedIn ?? true,
    account: async () => ({ status: 'ok', result: { account } }),
  });
const agy = (reply: 'ok' | 'expired' | 'silent', loggedIn = true) =>
  agyCliProbe({
    version: installed,
    unavailable: async () => null,
    hasLogin: async () => loggedIn,
    usage: async () =>
      reply === 'ok' ? { status: 'ok' } : { status: 'error', expired: reply === 'expired' },
  });

describe('codexCliProbe', () => {
  it('shows the version, login and plan, and neither the email nor an expiry', async () => {
    const found = await codex({ type: 'chatgpt', planType: 'plus', email: 'a@b.c' })();
    expect(found).toEqual({
      status: 'ok',
      summary: 'Logged in · Plus',
      details: [
        { label: 'Version', value: '1.2.3' },
        { label: 'Login', value: 'ChatGPT' },
        { label: 'Plan', value: 'Plus' },
      ],
    });
  });

  it('is an error for an API key', async () => {
    expect((await codex({ type: 'apiKey' })()).status).toBe('failed');
  });

  it('is not configured when missing or logged out', async () => {
    const missing = codexCliProbe({
      version: async () => ({ status: 'missing' }),
      unavailable: async () => null,
      hasLogin: async () => true,
      account: async () => ({ status: 'error' }),
    });
    expect((await missing()).status).toBe('not_configured');
    expect((await codex(null)()).status).toBe('not_configured');
    expect((await codex(null, { loggedIn: false })()).summary).toContain('codex login');
  });

  it('warns when the login cannot be checked', async () => {
    const found = await codex(null, { unavailable: 'Sandbox is unavailable' })();
    expect(found).toMatchObject({ status: 'warning' });
  });

  it('runs nothing of the CLI when there is no sandbox', async () => {
    const version = vi.fn(installed);
    await codexCliProbe({
      version,
      unavailable: async () => 'Sandbox is unavailable',
      hasLogin: async () => true,
      account: async () => ({ status: 'error' }),
    })();
    expect(version).not.toHaveBeenCalled();
  });
});

describe('agyCliProbe', () => {
  it('reports only that the login works', async () => {
    expect(await agy('ok')()).toEqual({
      status: 'ok',
      summary: 'Logged in',
      details: [{ label: 'Version', value: '1.2.3' }],
    });
  });

  it('warns for an expired token or a silent source, and asks to log in without one', async () => {
    expect((await agy('expired')()).summary).toContain('needs a refresh');
    expect((await agy('silent')()).status).toBe('warning');
    expect((await agy('ok', false)()).status).toBe('not_configured');
  });
});
