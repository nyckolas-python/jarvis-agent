# Changelog

What changed in Jarvis, by the day it landed in `main`. Newest first, no version numbers (there are no
releases). `STATUS.md` keeps the current state and what is next; this file keeps what was done.

**Rule:** a change that reaches `main` brings its entry with it. Add the bullet in the same pull request, under
the section for the day it will merge (create the section if it is missing). A direct commit to `main` carries
its bullet in that commit. Nothing is written after a deploy: the commit the server runs is shown by
`pnpm run redeploy`, and every commit before it is already listed here.

**Entry format:** a heading `## YYYY-MM-DD`, then bullets grouped as **Added**, **Changed**, **Fixed** or
**Ops** (config, server and memory work that is not code). Each bullet says what is different for the owner
or the operator and ends with the PR number or the short sha. Docs-only and test-only commits are left out
unless they change how people work.

## 2027-01-02

- **Added:** the sidebar shows the limits of `claude`, `codex` (30 days) and both `agy` model groups. A
  window nothing current is known about reads "unknown" with the last observation, never 0%. `codex` and
  `agy` limits are read again, without tokens, when the UI asks and they are older than 5 minutes.
- **Added:** /connections has Codex CLI and Antigravity CLI cards (version, login, and what the CLI
  reports about it). Their `--version` runs in the sandbox (ADR-0039), with no login file and no host.
- **Changed:** an `agy usage` report of a used up quota no longer stops a run or a review; only a refused
  request does.
- **Fixed:** `agy` no longer loses an owner message sent during or at the end of a run, and labels what it
  has to send again.
- **Added:** `agy` (Antigravity CLI 1.6.4) can execute a task: pick it in the composer. The model is
  `agy.model` in the config (default `gemini-4-carbon-medium`). It has the same limits as the `codex`
  executor (sandbox, no UI check, no spending cap, needs `review`), and its permission gate relies on the
  CLI's `strict` setting (ADR-0039). An exhausted quota was not tried with a real model.
- **Fixed:** a `codex` or `agy` task no longer offers a `claude` model, and an expired `claude` login no
  longer stops their runs.
- **Added:** `codex` can execute a task: pick it in the composer. It runs only inside the sandbox, has no UI
  check and no spending cap, runs its check commands in the sandbox (no Docker), and needs the `review`
  section in the config. An exhausted limit ends the run with the reset time. Not yet tried with a real
  model.
- **Fixed:** posting a message or archiving a thread can no longer undo an executor choice made at the same
  moment.

## 2027-01-01

- **Fixed:** an `agy` review round can no longer pass without proof that the whole request reached the model:
  the request goes on stdin with codes through its length, and the answer must return all of them.
- **Fixed:** a link with `..` after a linked directory no longer hides which file an instruction file leads
  to, so changing that file needs your permission.

## 2026-12-28

- **Added:** `agy` as a reviewer: `review.spec.provider` or `review.bugs.provider` may be `agy` (`model`
  optional). It runs only in the process sandbox, on a read-only copy; a used up quota or no login is
  reported before a reviewer starts. Before using it, run `pnpm --filter @jarvis/engine agy:probe`.
- **Added:** a branch that changes `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.agents/`, `.agent/` or
  `.gemini/` is pushed only after you allow it on a card, whichever provider wrote it.
- **Changed:** the `codex` and `agy` reviewers read the repository's `AGENTS.md`, also an untracked one in
  the clone root.
- **Added:** `codex` as a reviewer: `review.spec.provider` or `review.bugs.provider` may be `codex` (`model`
  optional, then codex's default). It runs only in the process sandbox, on a copy of the task's commit. The
  engine reads the codex limit before a round; with the limit used up or no login no reviewer starts, you get
  one message and the pull request waits until the limit resets, `codex login` or a change of `review`.
  Needs `codex` on the engine's machine and `codex login`. Nothing changes without the setting.
- **Fixed:** the sandbox proxy could cut the end of a large response when the server closed before a slow
  reader had taken it all.

## 2026-12-27

- **Added:** a process sandbox for the coming `codex` and `agy` providers: `bwrap` with no git tokens, network
  only through an allowlist proxy, memory, CPU and process limits (`sandbox` config section, default `1g`,
  `1.5`, `512`). Nothing runs in it yet; `pnpm --filter @jarvis/engine sandbox:check` shows whether it works
  on a machine (ADR-0039).
- **Added:** the composer has an «Executor» selector: the owner picks who executes a task before it is created.
  Only providers with an execution adapter are offered (now `claude`); without a choice nothing changes.
  Tasks, sessions, runs and stored limits now name their provider, and the session page shows it. Applies two
  database migrations that drop the old limits table and session column after copying them: rolling the code
  back needs a database backup (ADR-0038).
- **Added:** optional cross-review run by the engine: with a `review` section in the config
  (`{"spec": {"model": "opus"}, "bugs": {"model": "sonnet"}}`) two read-only reviewers check each build task,
  findings keep one id across rounds, and the first pull request waits for a passed round or for
  `limits.reviewRounds`. Only the `claude` provider for now. Without the section nothing changes. Applies a
  database migration (ADR-0037).

## 2026-12-25

- **Changed:** new task branches are named `feat/<KEY>-<slug>` or `fix/<KEY>-<slug>` (no key: `feat/<slug>`);
  open tasks keep `jarvis/<task-id>`. The pull request the engine writes says `## Checks` and names the real
  base branch, and workers are told not to mention the tool in other repositories.
- **Added:** each repository of `repos.allow` can have its own base branch: `repos.baseBranches`, for example
  `{"bitbucket:acme/site": "release/next"}`. Without an entry `repo.baseBranch` applies, as before (#1).

## 2026-12-24

- **Added:** Jarvis works with Bitbucket Cloud repositories: clone, draft pull request, CI statuses (Pipelines
  logs and re-run) and review comments. Set `BITBUCKET_TOKEN` (plus `BITBUCKET_EMAIL` for an API token), add
  `bitbucket:<workspace>/<repo>` to `repos.allow` and reviewer account uuids to `allowlist.bitbucketReviewers`.
  Not yet tried against a real account. Applies a database migration (ADR-0036).

## 2026-12-22

- **Fixed:** the worker no longer adds Claude's signature to commits and pull requests.
- **Added:** the engine removes task worktrees. A `create_task` that fails removes the worktree and local
  branch it made (for example a ui_check of a pull request with no merge base). Once an hour, the worktree of a
  task that ended `Done` or `Cancelled` over 7 days ago is removed, only when it has no uncommitted change
  outside `.jarvis/` and its commit is on a remote branch or is the head of the task's merged PR; otherwise it
  is kept and logged. `Failed` tasks keep theirs. Local branches and anything on the remote are never deleted.
  Leftovers of tasks from before this change are cleaned by hand once (T-40).
- **Added:** a build task is refused at once when Jarvis's token may not push to the repository. T-27 did all its
  work and learned it only when it opened the pull request.
- **Fixed:** the UI check can sign in to an app that uses Google sign-in with the Firebase Auth emulator. The
  test browser blocked `apis.google.com`, so the checks of T-34 and T-36 never got past the sign-in page.
- **Added:** a push on the phone and the desktop when a task waits for the owner (ADR-0035): after a minute, and
  once more after an hour. Off until `NTFY_URL` holds an ntfy topic URL. A push names only the task and what it
  waits for.
- **Changed:** the console of a run has a path at the top: task / all runs / this run / the subagent the log was
  opened at. From a subagent you return to the whole run's log, and from there to the list of runs. Before, the
  only link led to the task's Timeline.
- **Fixed:** the console names the subagent of a call again (the CLI renamed the tool from `Task` to `Agent`).
- **Added:** a research task can read Jarvis's own run statistics with two read-only tools (ADR-0034):
  `task_stats` (one task: time per stage, longest stay and its cause, runs, tokens and cost per phase,
  questions, check and CI rounds, errors and refusals; details per section on request) and `period_stats`
  (all tasks of a window: medians, the most expensive, longest and most blocked tasks, Blocked and Failed
  causes, stop reasons, failing tools). Build and ui_check runs do not see them; answers carry no owner
  messages or tool output. A red CI result now also records the names of the failed checks in the journal.
- **Fixed:** a task that was stuck in Fixing or Blocked only because of red CI returns to PR Open by itself when
  the same commit turns green, and its open question is closed. A PR merged or closed meanwhile ends the task.
- **Fixed:** a fix round looks at CI again before it starts. The worker no longer hunts for the cause of a
  failure that is already gone, and a failure replaced by a green re-run is not in its log file.
- **Added:** `pr_status`, a read-only worker tool: the state, commit and latest checks of the task's own PR. For a
  CI failure its code did not cause (an expired secret, a broken runner) the worker now says what is wrong and
  leaves the task watched in PR Open instead of blocking it with a question.
- **Fixed:** `propose_checks` works in Verifying, where a check command that cannot start leaves the task.
- **Fixed:** check commands find tools installed in `~/.local/bin` (`uv: not found` on the server).
- **Fixed:** an environment plan may set `AUTHOR_EMAIL` or the address of a login service
  (`FIREBASE_AUTH_EMULATOR_HOST`); they were refused as credentials.
- **Fixed:** a message sent right after a spec approval goes to the new session, not to the old one that is
  still finishing its turn.
- **Fixed:** a run the engine had queued to continue a task is no longer lost on a restart.

## 2026-12-21

- **Changed:** the task page shows one section at a time (Timeline, Spec & artifacts, PR · CI · Review, Runs
  & tokens, Journal) instead of all five stacked on one long page. The chips at the top are now tabs; the open
  one is in the address (`#task-runs`), so links to a section still work.
- **Changed:** the spec page a worker draws opens with the architecture after the change (who starts it, the
  entry point, the parts, the data, outside systems) and has an always-open "How it works" block under the
  title: the data flow with numbered arrows, the same steps in words, the terms, and what to know before
  approving. The alternatives behind a design choice are a table on its claim. The page is in the language
  the owner used in the thread (Ukrainian or English, English by default), labels included.
- **Fixed:** the spec page follows the app's theme, not only the system's: with the dark theme chosen in
  Jarvis on a light system it was light. Pages drawn earlier are fixed too.
- **Fixed:** an arrow of a spec-page diagram no longer runs under another box with its label half hidden: it
  turns on the free side, and when there is none the renderer tells the worker which box to move.

## 2026-12-20

- **Changed:** a build task no longer runs in one CLI session from first to last. Approving the spec starts a
  new session that builds from `spec.md` and `plan.md`, and a pull request that sat for over an hour is
  answered in a new session too (ADR-0030 amendment). The task page links the latest session; earlier ones stay
  reachable from the runs table. Why: on the server every build turn re-read ~107k tokens of spec drafting,
  and one late `open_pr` call cost $3.50 to restore a 379k-token session.
- **Changed:** the stage timeline and the runs table of a task show clock times ("13:46", "19 Dec, 13:46")
  instead of "3 hours ago → 3 hours ago"; a run and its subagents now use the same format.
- **Fixed:** the Overview's "Waiting for you" no longer counts archived threads, so it matches the sidebar.
- **Fixed:** PR comments of review bots are shown without their hidden HTML comment markers.
- **Fixed:** the comparison with the merge base installs dependencies in the folder each red check runs in
  (`cd client && …` → `client/`), not only in the repository root. In a repository whose packages live in
  subfolders the root install failed, the comparison was void, and the worker had to fix lint errors that were
  already on `main` (T-29 on the server: one extra check round and two unrelated files in the PR).
- **Fixed:** a thread whose only open card belongs to a cancelled task no longer sits under "Waiting for
  you": that card takes no answer.
- **Fixed:** a heartbeat line shows the command itself, not the `cd <worktree> &&` in front of it.
- **Fixed:** `start_dev_server` refuses at once, as `disabled`, when the chromium build of the UI check is
  not installed on the engine's machine, and names the install command. Before, the app came up, the
  `ui-tester` found no browser and the worker spent two attempts on it.
- **Fixed:** an engine restart no longer wakes a worker that had ended its turn with nothing new to do. Such
  a task gets one line in its thread instead (`Retry the stage or write to it to continue`). T-1 sat in
  `Fixing` and was woken on every deploy: 17 runs of one turn, about $2.90 each, to rewrite a 365k-token context.
- **Changed:** a conversation without a task moves from `Working` to `Settled` after a day without activity.
- **Changed:** progress lines show a file as `folder/file`, not as an absolute path of the engine's machine.
- **Changed:** the `project-knowledge` skill tells the worker to publish a UI check on the project's port plus
  20000; default ports (5173, 5180) were busy on the server and each refusal cost a start attempt.
- **Ops:** `limits.taskTimeoutMinutes` on the server is 180 (was 90); T-19 and T-22 had failed at 90 in the
  middle of real work. T-1, T-20, T-23 and T-24 cancelled by hand.
- **Fixed:** a task ends when its pull request does. A merged PR moves the task to `Done`, a closed one to
  `Cancelled`, each with a line in the thread; before, the task stayed in `PR Open` for good and a cancelled
  check on a closed PR started a fix round (T-24 was woken five times for about $1.50 each).
- **Fixed:** the time a run waits on a permission card no longer counts as worker time. Four unanswered
  `propose_checks` cards overnight had used 104 of T-14's 90 minutes and failed it.
- **Changed:** the usage meter in the sidebar shows the limits of the owner's Claude plan. The engine reads
  the plan (Pro, Max, Ultra) from the account profile the `claude` CLI keeps in `.claude.json` and sends it
  in `GET /api/overview`; the meter names the plan and shows the 5-hour row only on Pro and Max, or while
  the CLI reports a current one. On Ultra the stale `5h 0%` row is gone. (T-28, #31)
- **Fixed:** the spec page on a phone. A diagram fits the screen width instead of showing its left half (a tap
  on it switches to the full-size, scrolling picture and back), and the "Done when" table no longer makes the
  whole page wider than the screen. The engine adds this to the page it serves, so pages already drawn get it too.
- **Changed:** a worker run that raised a decision or a question card posts no closing text. It repeated the
  card and, on a phone, pushed `Approve` off the screen.
- **Changed:** the `ui_check` and `research` sections of the worker prompt live in `agent/prompts/worker.ui_check.md`
  and `worker.research.md` and are added only for a task of that kind; a build worker's prompt is a quarter shorter.

## 2026-12-06

- **Fixed:** page loaders (`Loading thread…`, `Loading task…`) sit centered instead of at the left edge (#30).
- **Added:** the spec reaches the owner as a page with diagrams. The worker draws `explain.html` from `spec.md`
  and `plan.md` before it submits; the decision card says the spec is ready and opens the page in a sandboxed
  frame or a tab of its own, and a reply made on the page lands in the composer. `spec.md` and `plan.md` stay
  for agents, and a card without a current page shows them as before (ADR-0033).
- **Added:** `pr-description` skill: every pull request body opens with a Logic/Tests/Docs stat line, then a summary, small schemes, what changed, real validation results, what is not done and how to test the branch (#27).
- **Added:** `CHANGELOG.md` and the rule that every change records itself there when it lands in `main`
  (#21).
- **Fixed:** task-list checkboxes in rendered markdown are named by their item text, so screen readers and
  axe can tell them apart (#20).
- **Changed:** `web-design-system` skill: `--color-text-faint` is the contrast-bound text colour,
  `--color-text-faint-decor` the decorative one (#20).
- **Changed:** `LEARNINGS.md` notes corrected: `pnpm` on PATH, the Playwright browser install (#20).
- **Ops:** server `USER.md` memory cleaned up: removed three outdated `quick-blog` entries and corrected one
  (backup in `~/.jarvis/backups/`).

## 2026-12-05

- **Fixed:** the 5-hour and weekly subscription limits show again, and PR checks no longer raise a
  duplicate-key warning (#19).
- **Fixed:** the daily token count is rounded where it becomes a DTO, so a fractional weighted sum no longer
  makes the web reject `/overview` and `/config` (#19).

## 2026-12-03

- **Added:** delete a chat thread or a single message; the runs table on the task page is wider (9570726).
- **Added:** tokens per run and per subagent on the task page, a resizable task panel with "View all"
  (97f591b); the subagents and skills under each run (e538736, 9b0c949, 8e2ed1d).
- **Added:** phone layout with a top bar, a sidebar drawer and Home Screen support (#15).
- **Added:** an owner message the worker has not read yet is shown as such; a task gets 90 minutes of active
  worker time (d2a1c20).
- **Added:** the engine auto-continues a worker that ends its run mid-task, but not a run of one turn
  (#13, #14).
- **Added:** the UI check gets the visible acceptance criteria, and workers never plan end-to-end tests (#17).
- **Fixed:** a worker keeps going without the owner after a rate limit or a crash (021f6b9).
- **Changed:** cache reads count at a tenth in the daily token budget; 5 UI start attempts are allowed by
  default (4b12bb7).

## 2026-12-02

- **Added:** research tasks: reviews, audits and investigations run read-only and end in a report, without
  spec, plan or PR (91c70bf).
- **Added:** worker pipeline v2: the worker is the main session, one `implementer` per lane, one read-only
  review gate (d909321, ADR-0030).
- **Added:** the worker chooses the check commands and proves they run; `propose_checks` corrects them after
  approval (bb6a356, ADR-0022 amendment).
- **Fixed:** `repos.allow` is read from the live config, so a hand edit applies without a restart (9122a8f).
- **Fixed:** the engine stops within seconds on SIGTERM instead of waiting for SIGKILL (df6adb5).
- **Fixed:** each run records its own per-model usage, not the session's running total (a071b26).

## 2026-12-01

- **Added:** the Graphite UI: one framed window, a resizable sidebar as the navigation with threads grouped
  Waiting / Working / Settled, a calmer thread view, a task panel, dark and light themes (spec
  `docs/specs/web-ui-graphite.md`, shipped from 2026-11-30).
- **Added:** the subscription's 5-hour and weekly limits, and tokens of runs that end without a result
  (984ad84); resolved model versions and quieter queued and answered messages (27db3c8).
- **Fixed:** start failures a retry cannot fix move the task to `Failed` and reroute the stranded queue to
  Jarvis (08326ec).
- **Fixed:** the engine survives the OOM killer taking one worker process (b1020e0).
