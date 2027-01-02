# engine: engineering learnings

**While working:** this file is append only. Read it before writing. If the lesson is already here,
extend that entry instead of adding a second copy. If an entry turns out wrong, add a new entry that
corrects it rather than editing history. Write entries with the `engineering-insights` skill.

**During a scheduled review** (quarterly, or when this file stops being useful):
- merge duplicates;
- delete entries about code that no longer exists;
- resolve contradictions explicitly.

## What Works

### 2026-12-01 — run `test:int` locally for one file

Docker Desktop must be signed in, and `jarvis-postgres-1` must be up. Then run:

```
set -a; . ~/.jarvis/.env; set +a
corepack pnpm exec vitest run --project int src/infrastructure/db/repositories.contract.int.test.ts
```

Run this from `engine/`. The int project needs `DATABASE_URL_TEST` from `~/.jarvis/.env`. One file runs
in about 1–2 s, so there is no reason to leave a repository change's contract test "for CI".

Without `~/.jarvis/.env` (a Jarvis worker's worktree, 2026-12-21 T-32), a throwaway container works:
`docker run -d --rm --name pg-test -p 127.0.0.1:55433:5432 -e POSTGRES_PASSWORD=<any> -e POSTGRES_DB=jarvis_test postgres:18-alpine`,
then `DATABASE_URL_TEST=postgres://postgres:<any>@127.0.0.1:55433/jarvis_test` before the same command; the
tests run the migrations themselves. `docker stop pg-test` removes it.

### 2026-12-21 — a hand-written `in` list in Drizzle `sql` needs its own parentheses

`sql\`… u.run_id in ${sql.join(ids.map((id) => sql\`${id}\`), sql\`, \`)}\`` renders `in $1, $2` and
Postgres answers a bare `42601` syntax error with only a character position. Write
`in (${sql.join(…)})`. The in-memory fake cannot catch this; only the Postgres half of
`repositories.contract.int.test.ts` does. A JS `RegExp.source` such as `"ok"\s*:\s*false` passes as a
parameter to Postgres `~` and `substring(… from …)` unchanged, so one regex can serve both the SQL
and the fake (`JARVIS_REFUSAL_*` in `ports/run-repository.ts`).

### 2026-12-06 — `claude -p` `Read` opens a 10 MB image and a 10 MB PDF; a long PDF needs `pages`

Measured with claude 2.1.337 on the subscription, `--allowedTools Read`, files outside the cwd:
- PNG of 2 KB, 5 MB and 10 MB: all read; an image costs about 2–4k extra cache-creation tokens (it is downscaled), so size is not the cost driver.
- PDF of 3 pages and a PDF of 10 MB (3 pages): read. A PDF of 30 pages fails without `pages` with "This PDF has 30 pages, which is too many to read at once. Use the pages parameter … Maximum 20 pages per request."; the run recovers by retrying with a range.
- So `attachments.maxFileMb` stays 10, and the prompt rule is "read a PDF of more than 10 pages in page ranges".
- `--output-format json` prints an array of events; the `result` element is the last one.

## What Doesn't Work

### 2026-12-20 — editing an engine file while a local task runs kills the run

`pnpm dev` runs the engine under `tsx watch`: saving any file in `engine/src` restarts it and the live worker
run ends as `interrupted / killed`. Recovery restarts the worker at the same stage, so nothing is lost, but the
run's usage is recorded as 0 and the numbers of that smoke task are no longer clean. Wait for the run to end
(or use `pnpm --filter @jarvis/engine start`) when you measure a pipeline.

### 2026-12-01 — local runs of tasks that target another repo

When a task's `targetRepo` (e.g. `burnjohn/quick-blog`) differs from the local `repo.path` and
clone-on-demand is off, every start fails with `GitWorktreeManager: task targets "…" but clone-on-demand
is not configured`. Run local smoke tests against the default repo (`~/projects/jarvis-sandbox`) instead.

## Codebase Patterns

### 2026-12-27 — journal event types already have readers

`review_round` is read by `journal-text.ts` and counted by `get-task-stats.ts`. A new event with other
fields needs its own type (`cross_review_round`). Grep the type string before reusing it.

### 2026-12-06 — chat attachments: where the lifetime rule lives, and three traps

Design is ADR-0032. What a future session needs:
- **Lifetime** is `SweepAttachments` (`application/attachments`), run by the supervision timer (every 10 s) and once from `ArchiveThread`. A claimed file goes when a terminal task of its thread has `updatedAt` at or after the file's message, and no run of the thread is running; an archived thread with nothing going on loses everything. "The task ended" is read from `updatedAt`, so any later write to a finished task moves the cut-off; the code does not touch finished tasks, and the sweep test `keeps a file sent after the task ended` guards the common case.
- **Claiming happens inside the message transaction** (`PostOwnerMessage`): the copy is made before the commit, `unclaim` on a throw, `releasePending` after the commit. The in-memory unit of work cannot fail a commit, so the rollback path is tested through a refused id, not a DB error.
- **Fastify**: a content-type parser registered inside the route plugin is scoped to it. `text/plain` still has Fastify's own parser, so an upload as `text/plain` reaches the store and is refused there (400), while `image/svg+xml` or `application/zip` get 415 before a byte is read. The size check runs in `preParsing` from `Content-Length`; the parser ceiling is 64 MB.
- **`prettier --write src` reformats files you did not touch** (the repo is not fully prettier-clean). Format only the files you changed, or revert the rest; a drive-by reflow ends up in the diff.
- Playwright cannot run next to a dev stack: `playwright.config.ts` refuses to reuse ports 4310 and 5180.

### 2026-12-06 — the spec page (`explain.html`) is not an artifact, and the card flag is a timestamp comparison

ADR-0033. The worker writes `<artifactsDir>/explain.html`; it is deliberately not in `ArtifactNameSchema`, so
`ArtifactStore.readExplain` / `GetExplain` / `GET /api/tasks/:id/explain` handle it and the artifact routes
never list it.
- The route sends `EXPLAIN_CSP` (`explain-page.ts`): `sandbox allow-scripts` without `allow-same-origin`,
  `default-src 'none'`. Test with a real browser: a `fetch` from the page is refused by the policy.
- `SubmitSpec.explainIsCurrent` sets `explain: true` on the decision card only when the page's mtime is not
  older than `spec.md` and `plan.md`. A worker that edits the spec after drawing the page makes the card fall
  back to the Markdown files; the prompt says to draw the page last.
- The page picks light or dark with `prefers-color-scheme`, and a sandboxed frame only sees the system
  setting, never the app's `data-theme`. `GET …/explain?theme=dark|light` makes `prepareExplainPage` rewrite
  those media queries to `all` / `not all` at serve time, so stored pages follow the app without a redraw.
- The skill's renderer writes `fonts.googleapis.com` links; `prepareExplainPage` removes them (the policy would
  block them anyway). The `xmlns` of inline SVG is a namespace, not a request.
- The renderer (`agent/skills/visual-explainer/plan/render.mjs`) is plain Node with no browser, so it runs in a
  worker run. It checks cited files against `--root`, so a page that cites a path that does not exist is
  refused with a `✗` and nothing is written.
- The fake worker for e2e (`engine/test/fake-claude/e2e.worker.context.json`) writes a fixture `explain.html`.
- 2026-12-20: phone fixes for the page go into `prepareExplainPage` (`PHONE_FIT`), not into the vendored skill's
  CSS: they survive a skill update and reach pages already drawn. What broke at 327–390 px: `.ve-svg` has
  `min-width: 520–700px` and its `.frame` scrolls, so half the diagram is hidden; `.plan-col` is a grid with an
  auto column, so the `.done` table's min-content widens the page. Measure in the embedded frame (327 px wide
  in the card), not only at 390.

### 2026-12-03 — deleting a thread: FK order, and the journals' triggers need a transaction-local opt-in

`ThreadRepository.deleteWithContents` removes children first because no FK has `on delete`: run events,
permission requests, runs, sessions, watches, task events, messages, tasks, then the thread. `runs.session_id`
points at `sessions`, and `permission_requests.run_id` at `runs`, so sessions go after runs.
- `task_events` and `run_events` have `BEFORE UPDATE OR DELETE` triggers (ADR-0008). Migration 0011 lets a
  DELETE through only when `current_setting('jarvis.purge_journals', true) = 'on'`; the repository sets it with
  `set_config(..., true)`, which is transaction-local. UPDATE is still refused, and the append-only int test holds.
  Outside a transaction (autocommit) that flag dies after its own `select`, and the next DELETE hits the trigger:
  the in-memory fakes passed, only the Postgres contract test caught it. So `deleteWithContents` opens its own
  `db.transaction(...)`, which becomes a savepoint when the caller already has one.
- `architecture.test.ts` bans `delete(taskEvents)`; `infrastructure/db/thread-repository.ts` is its only exemption.
- A new table with a FK to threads, tasks, runs or sessions must be added to `deleteWithContents`, to the
  in-memory fake in `in-memory-repositories.ts`, and to the contract test, or deleting a thread fails on the FK.
- Artifact folders are removed after the commit (`ArtifactStore.remove`), best-effort: a failure is logged only.

### 2026-12-01 — a run's resolved model id is already stored, in the keys of `runs.model_usage`

`runs.model_usage` is a jsonb object, and its keys are the resolved ids (e.g. `claude-sonnet-5-5`). They
come from the CLI's `result.modelUsage`, and the usage report's "by model" group reads them.
- To show model versions, read those keys: `RunRepository.recentModelIds`, then `GetModels`, then
  `GET /api/models`.
- An alias maps to an id by its family word, and the latest run wins.
- Don't parse the stream-json `init` event or hard-code versions.

## Tool & Library Notes

### 2026-12-27 — what Codex CLI 0.146.0 gives a caller

`codex exec --json --output-schema` answers as JSON lines (`item.completed` holds the text,
`turn.completed` the token usage). `codex app-server` answers `account/rateLimits/read` with
`usedPercent`, `windowDurationMins` and `resetsAt`, and with `approvalPolicy: untrusted` it sends
`item/commandExecution/requestApproval` to the client, which can decline. File-change and network
approvals were not tried.

Inside `bwrap` codex's own sandbox cannot start: every command fails, yet `exec` exits 0 with a
schema-valid answer made of invented facts. Run it with `--sandbox danger-full-access` and treat failed
commands as no review. `account/read {refreshToken: true}` rewrites `auth.json` in place (a file bind
mount is enough); a read-only mount is enough for `exec`. `*.oaiusercontent.com` and `ab.chatgpt.com` are
refused by the allowlist and codex works without them.

A zod `.default()` survives `.optional()`: an optional model built from a defaulted schema still gets
the default.

A proxy that destroys the client when the upstream closes loses the tail only when the unread rest is just
above the socket buffers, so a test has to sweep sizes, not send one large body.

- **A push that may only create a branch (2026-12-25).** `--force-with-lease=<ref>:` with an empty expected
  value fails with `stale info` when the ref exists, and can never overwrite anything.

### 2026-12-06 — `claude auth status` keeps the plan from login time; the account profile is current

- After a plan change (Max 5x → Ultra) `claude auth status --json` still said `planTier: "max_5x"`: it keeps
  what the login token said. `.claude.json` (in `$CLAUDE_CONFIG_DIR`, else `$HOME`) has an `oauthAccount`
  block the CLI refreshes itself (`profileFetchedAt`); there `organizationRateLimitTier` already read
  `default_claude_max_20x` (Ultra is the renamed Max 20x). `claude-plan-source.ts` reads only the two plan
  fields from it; the block also holds the email and ids, so never log it.
- `rate_limit_event` lists in `unifiedWindows` only the windows the plan has (on Ultra only `seven_day`).
  `mergeSubscriptionLimits` keeps a window a newer event leaves out, so a 5-hour window from the old plan
  stays stored after its reset; the meter hides it by plan, not by deleting it.

### 2026-12-22 — removing a task worktree safely: what git tells you and what it does not

- `git branch -r --contains HEAD` reads the remote-tracking refs as last fetched. Fetch with `--prune` first,
  or a branch deleted on GitHub (the usual state after a merge with "delete branch") still counts as "on the
  remote". After a squash merge the task's commits are on no branch at all: only the PR's `headSha` and
  `state: 'merged'` say they are safe (`SweepWorktrees.mergedAt`).
- `git worktree remove` refuses with untracked files, and the engine's own `.jarvis/` is untracked, so it needs
  `--force`; decide safety *before* (`git status --porcelain` minus `.jarvis/`), never through git's refusal.
- Run `git worktree remove` from the main repository, found with
  `git rev-parse --path-format=absolute --git-common-dir` in the worktree. That works the same for the
  default repo and for clones under `reposRoot`. A research directory without a repo has no `.git` entry, so
  `rev-parse` there would climb to whatever repository encloses it; test for `.git` first.

## Recurring Errors & Fixes

### 2026-12-20 — a short run on a long session is the expensive one; look for them first

A resumed session whose cache has expired (an hour idle) rewrites its whole context before the first turn:
150–365k tokens, $1.50–2.90, even when the run then says "nothing to do" in one turn. On the server 27 such
runs (`turns <= 5 and tokens_cache_write > 100000`) were 23% of all worker cost. Their causes, all in the
engine and none in the prompt: `ResumeAfterRestart` woke every task in a worker stage on each deploy (17 runs
of T-1); a cancelled check on a closed PR read as a CI failure (T-24); a permission card held a run for 30
minutes and its wait counted as worker time (T-14). When you audit cost, run that query with the journal
event next to each run's start before you touch the pipeline or the models.

A task is not one session (ADR-0030 amendment, same day). `AnswerDecision` clears `workerSessionId` on approval
and `StartRun.wentCold` drops a `PR Open`/`Fixing` session idle for over an hour, so `prepareWorker` creates
the next one and adds the `FRESH_SESSION` notice. A test that expects `s-1` after approval is now `s-2`. Before
you make another stage start a new session, check that everything it needs is in an artifact or a commit:
`Context` and `Implementing` hold work that is only in the session, which is why they keep theirs.

### 2026-12-04 — a fractional token count in a DTO hides the whole page

`CACHE_READ_BUDGET_WEIGHT` makes the daily spend a fractional sum (cache reads count 0.1), while
`UsageDto.todayTokens` is `z.number().int()`. The engine sent `1177221.9`, so the web's Zod parse rejected
all of `/overview` and `/config`. Overview and Config showed "The engine sent an unexpected response", and the
sidebar limit meters disappeared. Anything weighted must be rounded where it becomes a DTO (`usageOf` does
`Math.round`). The engine does not validate its own responses, so only the client notices.

### 2026-12-01 — a start failure that retries forever and strands the owner's queued message

Symptom: the same `Could not start the run: …` system line piles up in a thread, and an owner message to
the task's worker stays `queued`.
- Cause: `RunScheduler.attempt` drops a task from the queue when its start throws and leaves it in its
  stage. Every later trigger (owner message via `deliverToWorker`, answer, engine restart via
  `ResumeAfterRestart`, `Retry`) starts it again and fails the same way, posting a line each time. The
  message was addressed to the worker (`taskId` set), which never started, so nothing took it.
- Rule: an adapter throws `NonRetryableStartError(message, fix)` (`application/errors.ts`) for a failure
  a retry cannot change: clone-on-demand not configured, repo not allowed, clone failed. They are
  classified in `GitWorktreeManager.resolveSourceRepo`. Any other error is transient.
- On `NonRetryableStartError`, `RunScheduler.failTaskStart` moves the task to `Failed` (cause
  `start_failed`), posts one message with the fix, and sets queued worker messages to `taskId = null`
  so a dispatcher turn takes them. `Failed` fits because `Blocked` only exits through a question card,
  while `Retry` leaves `Failed`.
- A transient error is posted once per distinct text per task (`startErrorSaid`).
- New adapter failures that a retry can't fix must throw `NonRetryableStartError`, not a plain `Error`.

### 2026-12-22 — a stuck task: look at who is allowed to move it, not only at the worker

- `Fixing` and `Blocked` have no timer. If the reason for the stage disappears outside (CI re-run, PR merged),
  something in the engine must notice; the worker is not running.
- GitHub keeps every run of a check on a commit. Any "is CI red" question goes through `latestByName` or
  `ciState` in `domain/watch.ts`; filtering the raw list finds failures that were already replaced.
- A task can change its session while the old process still runs (`workerSessionId` against
  `LiveRun.sessionId`). Send input to a live run only when they match; `RunScheduler.afterExit` starts the rest.
- The scheduler's queue is in memory. A journal event that means "a run was queued" belongs in `NEW_WORK` of
  `resume-after-restart.ts`.

## Session Notes

## Open Questions

- **A check command's folder is part of the command (2026-12-20).** Workers write checks as
  `cd server && npm test`. Anything the engine does around a check (the install on the merge base) must
  happen in that folder: `commandFolder` in `base-comparison.ts` reads it. A root lockfile proves nothing;
  `quick-blog` has `package-lock.json` in the root with no `package.json`, so `npm ci` there always fails.

### 2026-12-27 — replacing a column without the interactive rename prompt of `drizzle-kit generate`

`generate` asks "created or renamed?" when one table gains and loses a column at once, and hangs without a
terminal. Generate twice: first with the new columns next to the old ones (append the data copy to that SQL
by hand), then with the old ones removed. See `drizzle/0014` and `0015`.

### 2026-12-27 — process sandbox (`infrastructure/sandbox`)

- `bwrap --clearenv` clears only the command's environment; bwrap's own stays readable in
  `/proc/1/environ` inside the sandbox. Spawn it with a minimal environment.
- systemd accepts `MemoryMax` for a controller that is not delegated and ignores it: read `memory.max` of
  the scope to know the limit holds.
- A scope over its memory limit is stopped with SIGTERM by default; `OOMPolicy=kill` kills it all at once.
- `FileConfigProvider.load()` starts a file watcher: a one-shot script must `close()` it or never exits.
- `agy models` inside the sandbox reported "You are not logged into Antigravity" with `~/.gemini` and
  `~/.config/antigravity` mounted, read-only and writable, while it works outside. The proxy refused only
  `play.googleapis.com` (telemetry), so the allowlist is not yet proven for a signed-in `agy`; the login
  mounting of the adapter has to find what else it reads.
  Found (2026-12-28): without `DBUS_SESSION_BUS_ADDRESS` agy reads `antigravity-oauth-token`, not the
  `antigravity-oauth-token-unified` the login wrote. A dead bus address, that file and the empty
  `~/.gemini/antigravity-unified-session` are enough. It renews the token by a rename, which fails on a
  bind-mounted file: mount its directory for that.

### 2027-01-01 — `agy` request delivery (`infrastructure/agy`)

- `agy` 1.6.4 takes the request on stdin with `--print= --input-format stream-json --output-format
  stream-json`, one line `{"event":"user","message":{"role":"user","content":…}}`. The answer is
  `{"event":"result","result":{…}}`, with the same fields inside as `--output-format json`.
- Resolve a git symlink segment by segment against the tree's links: `path.posix.join` removes `..` textually,
  which is wrong after a linked directory.
- The sandbox's protected Jarvis home covers worktrees and clones too: an executor needs them as mount
  exceptions (`sandbox/bwrap-sandbox.ts`).
- `codex app-server` can send `turn/completed` in the same chunk as the `turn/start` reply
  (`codex/codex-runner.ts`, `startTurn`).
- Host git in a worktree a sandboxed executor wrote must never enter a submodule: `git add`, `git status`
  and `git fetch` (on-demand recursion) all run programs named in the submodule's own config. Exclude
  gitlinks from `add`, pass `--ignore-submodules=all` to `status` and `--no-recurse-submodules` to `fetch`,
  and read the folders directly (`git/submodules.ts`). For claude tasks `status` stays as git does it.
- `agy` 1.6.4 with `toolPermission: "strict"` asks permission even for `read_file` and MCP calls (as
  `call_mcp_tool` with `{ServerName, ToolName, Arguments}`); `.agents/hooks.json` in the working folder runs
  commands without asking (`agy/agy-policy.ts`).
- A foreign CLI never runs on the host, `--version` included (ADR-0039): use `sandboxedVersion`
  (`sandbox/version.ts`). The forwarder exits 127 when the command is not in the sandbox, and `codex`
  prints a PATH-alias warning under `/tmp` but still answers.
- `agy usage` fails without `www.googleapis.com`, `agy acp` does not (`agy/agy-executor-sandbox.ts`).
- agy can write its state folder, so a link left there would redirect the engine's token copy on the host:
  remove the path first and copy exclusively.

- `agy acp` answers a prompt only when the turn ends, so the reply cannot tell whether the prompt was taken:
  treat the first `session/update` of activity as the receipt (`agy-runner.ts`, `held`).
