import type { AgentRunner } from '../../application/ports/agent-runner.js';
import { LOGIN_FAILED } from './agy-runner.js';

/** How often a login known to be dead is looked at again. */
const RECHECK_MS = 60_000;

/**
 * Remembers that an agy run ended on a dead login, so no further agy run starts on it. While it is
 * dead, asking also renews a copy of the token in the background (no model tokens); once that works,
 * agy runs start again.
 */
export function watchAgyLogin(
  runner: AgentRunner,
  renew: () => Promise<boolean>,
  nowMs: () => number = Date.now,
): { readonly runner: AgentRunner; expired(): boolean; dead(): boolean } {
  let dead = false;
  let checkedAt = 0;
  const recheck = (): void => {
    if (nowMs() - checkedAt < RECHECK_MS) return;
    checkedAt = nowMs();
    void renew().then((ok) => {
      if (ok) dead = false;
    });
  };
  return {
    runner: {
      start: (spec, listener) =>
        runner.start(spec, {
          event: (body) => listener.event(body),
          session: (id) => listener.session(id),
          usage: (id, usage) => listener.usage(id, usage),
          subscriptionLimits: (limits) => listener.subscriptionLimits(limits),
          exit: (outcome) => {
            if (outcome.type === 'exit' && outcome.message === LOGIN_FAILED) {
              dead = true;
              checkedAt = nowMs();
            }
            return listener.exit(outcome);
          },
        }),
    },
    /** The same answer without a renewal: for reads that must not touch the login. */
    dead: () => dead,
    expired: () => {
      if (dead) recheck();
      return dead;
    },
  };
}
