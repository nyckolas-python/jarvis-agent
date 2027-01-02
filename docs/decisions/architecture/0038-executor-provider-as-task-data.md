# ADR-0038: the executor provider is data of the task

- Status: accepted
- Date: 2026-12-27

## Context

Tasks should be executable by providers other than `claude` (ADR-0037 already names `codex` and `agy` as
reviewers). The data model and the run port assumed one provider.

## Decision

- The engine holds a registry of providers with their capabilities (`review`, `execute`, `resume`,
  `approvals`, `limits`), filled in `container.ts` from the adapters wired there. Only a provider with
  `execute` can be chosen.
- A thread stores the owner's choice; a task takes it at creation and keeps it. Without a choice it is
  `claude`. Sessions and worker runs record the task's provider; the dispatcher is `claude`.
- A session is resumed only by the provider that made it.
- Limits are stored per provider, quota group and window in `provider_limits`. Groups: `subscription`
  (claude, codex), `gemini` and `claude_gpt` (agy). Windows: `five_hour`, `seven_day`, `thirty_day`. The
  overview serves every group; codex and agy are re-read, without a token renewal, when it is asked for and
  they are older than 5 minutes.

## Consequences

- Adding an executor means an execution adapter and one registry entry.
- Changing the executor of an existing task is not supported.
- The migration drops `subscription_limits` and `sessions.claude_session_id` after copying them: rolling
  the code back needs a database backup.
