# ADR-0037: Engine-run cross-review with named model providers and a findings register

- Status: accepted
- Date: 2026-12-27
- Amends: CON-01, CON-07, ADR-0003, ADR-0004, ADR-0030

## Context

The review gate is one `reviewer` subagent inside the worker's own process. The engine knows no
verdict, counts no review rounds before the pull request, and a finding has no identity between
rounds. The owner also wants Codex CLI and Antigravity CLI as independent reviewers.

The worker's `AgentRunner` port describes a long interactive session with Claude-specific
protections (permission prompt tool, strict MCP config, deny rules). Other CLIs cannot enforce them.

## Decision

1. A second port, `ModelProvider`: one request (directory, prompt, JSON schema, model, timeout), one
   result (`ok`, `not_logged_in`, `quota`, `malformed`, `timeout`, `unavailable`, plus tokens or
   null). `AgentRunner` does not change.
2. Providers are named `claude`, `codex`, `agy`. `claude` and `codex` are implemented; `codex` runs inside the
   engine-built `bwrap` sandbox (ADR-0039). `agy` is implemented too (ADR-0039 amendment). They are reviewers
   only: the worker stays on Claude. Only official CLIs on a subscription login, never API keys.
3. With a `review` section in the config, the engine runs two read-only reviewers in parallel on the
   worktree's HEAD (`run_review`, worker only): `spec` and `bugs`.
4. The engine owns the findings register in Postgres. It gives ids `F-<n>`, merges findings of one
   round with the same file, category and overlapping lines, and asks every later round for one
   conclusion per open finding. A finding is `fixed` only when no reviewer says it is still present.
5. A round closes only when both reviewers give a valid answer on the same HEAD; otherwise it is
   `incomplete` and does not count. There is no silent fallback to another provider.
6. `open_pr` refuses until a closed round passed on the current HEAD. When `limits.reviewRounds`
   closed rounds are used up, the pull request opens and the engine lists the open `must` findings.

## Consequences

- Without the `review` section behaviour is unchanged.
- A review costs two extra `claude` processes per round; their tokens count toward the daily budget.
- The register's migration and SQL repository are exercised only by the integration tests in CI.
