# ADR-0039: Foreign CLIs run in a bwrap sandbox behind an allowlist proxy

- Status: accepted
- Date: 2026-12-27
- Amends: ADR-0037

## Context

`codex` and `agy` cannot enforce the protections a `claude` run has: their own sandboxes read the
whole disk or write without asking. Before either reviews or executes a task, the engine has to
isolate the process itself, without root and without a server change.

## Decision

1. One port, `ProcessSandbox`, for every foreign CLI, with live stdin and stdout. `claude` is not
   run through it and its arguments and environment do not change.
2. `bwrap` with every namespace unshared. The process sees system directories read-only, the listed
   mounts and its own `/tmp`, `/proc`, `/dev`. Mounts that would expose `~/.jarvis` (other than the
   task directories), `~/.ssh`, git or GitHub credentials, `~/.claude` or `/etc/jarvis` are refused,
   and so are variables that look like credentials.
3. The network namespace is empty. A forwarder inside the sandbox pipes `127.0.0.1:3128` to a Unix
   socket where the engine's proxy accepts only `CONNECT <allowed host>:443`, resolves the name and
   refuses non-public addresses.
4. Each sandbox is a transient user scope (`systemd-run --user --scope`) with memory (no swap), CPU
   and process limits from the `sandbox` config section.
5. No fallback: if `bwrap`, the user manager or the cgroup limits do not work (macOS included), the
   sandbox is unavailable and nothing runs.
6. The process works on a copy of the repository with no remote and none of the engine's git config.
   Only the engine pushes (ADR-0022).

## Codex reviewer (amendment, 2026-12-28)

- Hosts: `chatgpt.com` and `auth.openai.com`.
- Codex's home is an empty directory in the sandbox with one mounted file, `~/.codex/auth.json`. It is
  read-only while a review runs. The token is renewed by a separate `app-server` run with no task text, code
  or model, one at a time, and only that run may write the file.
- Codex runs with its own sandbox off: inside `bwrap` it cannot start, every command fails and the model
  still answers in the required shape. A round whose commands a sandbox stopped, or could not read anything,
  is not counted.
- Accepted risk: codex can read its own login file. Hostile text in a diff could make it send the token to
  an allowed host or put it into an answer. Token-like strings are removed from answers, which is not a
  guarantee.

## Consequences

- Allowed hosts remain a way to send code out; the proxy does not read TLS.
- Sandboxes are counted in `user-1000.slice`, not in `jarvis.slice`. Keeping them there needs
  `Delegate=yes` on the engine unit, a server change.
- The `agy` allowlist is not proven yet: inside the sandbox `agy models` did not find its login, so the
  `agy` adapter has to confirm it (see `engine/LEARNINGS.md`).
- A CLI's own sandbox cannot start inside `bwrap`; adapters must turn it off.
- Tests with a real `bwrap` are skipped where user namespaces or a user systemd are missing.
  `pnpm --filter @jarvis/engine sandbox:check` proves the isolation on a given machine.

## Confirmation

`engine/src/infrastructure/sandbox/*.test.ts` and `sandbox:check`.
