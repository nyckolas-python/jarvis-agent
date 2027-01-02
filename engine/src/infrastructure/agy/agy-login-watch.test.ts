import { describe, expect, it, vi } from 'vitest';
import type { RunListener, RunSpec } from '../../application/ports/agent-runner.js';
import { watchAgyLogin } from './agy-login-watch.js';
import { LOGIN_FAILED } from './agy-runner.js';

describe('watchAgyLogin', () => {
  it('holds agy after a dead login until the token renews', async () => {
    let heard: RunListener | undefined;
    let now = 0;
    const renew = vi.fn().mockResolvedValue(true);
    const watch = watchAgyLogin(
      {
        start: (_spec, listener) => {
          heard = listener;
          return { send: () => {}, stop: () => Promise.resolve() };
        },
      },
      renew,
      () => now,
    );
    const exit = vi.fn().mockResolvedValue(undefined);
    watch.runner.start({} as RunSpec, { exit } as unknown as RunListener);

    await heard?.exit({ type: 'exit', code: null, message: LOGIN_FAILED });

    expect(exit).toHaveBeenCalled();
    expect(watch.expired()).toBe(true);
    expect(renew).not.toHaveBeenCalled();

    now = 60_000;
    expect(watch.expired()).toBe(true);
    await Promise.resolve();
    expect(watch.expired()).toBe(false);
  });
});
