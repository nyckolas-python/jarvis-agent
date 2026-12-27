---
name: run-plan
description: How the worker executes an approved build-task plan (ADR-0030) — Quick and Small modes by itself, Big mode with one implementer per lane briefed by scripts/brief.sh and recreated on hand-off, decisions collected into decisions.md, the full checks run by the worker, the owned-paths check, and the single reviewer gate (Must / Should / Consider, at most 3 rounds). Load it when a build task enters Implementing and again before Reviewing.
---

# Run the plan (the worker is the orchestrator)

You own the run. Helpers do one lane or one review and return a short report. Memory lives in files in
`<artifactsDir>`: `spec.md`, `plan.md`, `tasks.md`, `decisions.md`, `review.md`. You never hand anyone your
conversation.

Scripts (this plugin): `${CLAUDE_PLUGIN_ROOT}/scripts/brief.sh` and
`${CLAUDE_PLUGIN_ROOT}/scripts/check-owned-paths.sh`.

## Start (once, when Implementing begins)

1. `report_stage Implementing`.
2. Write the current commit into `plan.md`'s frontmatter as `base: <sha>` (`git rev-parse HEAD`): the
   owned-paths check and the reviewer's diff are measured from it.
3. Start `decisions.md` from the template if it does not exist.

## Quick and Small: you do the tasks

Work through `tasks.md` in order. Per task: the test for its criterion first, then the code, then the task's
**narrow** check (one test file or filter, one package's typecheck), at most 5 red attempts, then commit and tick
it. Record any decision the spec did not take in `decisions.md` as you go. No implementers.

## Big: one implementer per lane

- **L0 first.** Run the contract lane (yourself when it is small, or one `implementer`) and commit it. No other
  lane starts before the contracts exist.
- **Then each lane, in order.** Generate the brief and pass it **verbatim**, plus the memory entries for this
  repository; add nothing from your conversation:

  ```sh
  ${CLAUDE_PLUGIN_ROOT}/scripts/brief.sh <artifactsDir> L1
  ```

- **Fresh agent on every hand-off, never a resumed one** (a resumed agent carries its whole context back).

### When an implementer returns

1. Read its report and the hand-off line under its lane in `tasks.md`.
2. Copy its `## Decisions I made` into `decisions.md` (one line each, with who). Insight candidates: if one is a
   non-obvious, recurring fact about this repository with a source, `note_insight` it; otherwise drop it.
3. Blocked (a contract does not fit, a file outside its owned paths)? Decide: change the contract yourself and
   note it in `decisions.md`, move the task to another lane, or `ask_owner` when it changes the spec.
4. Open tasks left in the lane? Start a **new** `implementer` with a fresh brief. Lane done? Next lane.

## Integration (you, not a helper)

When every task is ticked:

1. Run the repository's whole check list (the commands in `plan.md` → Verification) yourself, with quiet
   reporters. Fix seams yourself or give a red result back to the owning lane as a new task with the output.
2. Big mode: `${CLAUDE_PLUGIN_ROOT}/scripts/check-owned-paths.sh <artifactsDir>/plan.md` must print
   `owned paths OK`. A file outside every lane is either a plan gap (add it to a lane in `plan.md` and say so in
   `decisions.md`) or a mistake (revert it).
3. Keep the output of both: the reviewer gets it.

## The gate: one reviewer, at most 3 rounds

**First: `report_stage Reviewing`, then call `run_review`.** `{"ok": false, "reason": "not_configured"}` → the
rest of this section applies (the `reviewer` subagent is the gate). Anything else → the engine's cross-review is
the gate; see "Cross-review" below and start no `reviewer`.

`report_stage Reviewing`, then start one `reviewer` with a brief of files and facts only:

```
Round <n>/3
Spec: <artifactsDir>/spec.md   Plan: <artifactsDir>/plan.md   Decisions: <artifactsDir>/decisions.md
Base: <base sha from plan.md>  Owned-paths check: <its output, or "not a Big plan">
Checks I ran: <command → last lines of each>
Repository rules: AGENTS.md (+ the module AGENTS.md files the diff touches)
Memory entries: <id: fact, …>
Rounds 2–3 only: previous report in <artifactsDir>/review.md; fix diff: git diff <sha before fixes>..HEAD
```

Append its report to `review.md` under `## Round <n>`. **You count the rounds; never start a fourth reviewer for
this branch.** The engine also counts `limits.reviewRounds` across fix rounds.

- **Must** → new tasks in the owning lane of `tasks.md`; fix them (yourself, or a fresh implementer for that
  lane), re-run the affected checks, then the next round.
- **Should** → fixed in round 1 only; from round 2 on they are Consider.
- **Consider** → not fixed; they go into the PR body as a list.
- Verdict `PASS` → go on (the UI check, then the PR).
- `ROUNDS EXHAUSTED` (a Must still open after round 3) → stop fixing. Open the PR as usual and put every open
  Must under **Open questions** at the top of the PR body, so the owner decides.

The reviewer fixes nothing and never sees your reasoning; do not paste it into the brief.

## Cross-review (`review` in the config, ADR-0037)

Two reviewers the engine runs on HEAD; it keeps the findings register (`F-<n>`) and counts the rounds. Commit
first. Per round, append the findings and verdict to `review.md` under `## Round <n>`.

- Open `must` → fix, re-run the affected checks, commit, `run_review` again. Open `should` → fix after round 1
  only. `consider` → into the PR body as a list.
- You cannot close or dispute a finding: the next round's reviewers decide.
- `complete: false` → the round did not count; see `failures`. `not_logged_in` and `quota` are for the owner
  (already told in the thread): `ask_owner` whether to wait or change the config. Other reasons: call
  `run_review` once more, then `ask_owner`.
- `recurring` names categories and files that reviews of earlier tasks reported: check those places.
- Verdict `pass` → go on. `open_pr` refuses (`review_required`) until a round passed on HEAD, so commit nothing
  after the last round without reviewing it (a fix from the UI check needs another round).
- `rounds_exhausted` or `roundsLeft: 0` without a pass → call `open_pr`: the engine lists the open `must`
  findings in the PR.

## At the end

`result.md` gets the pipeline line: mode, implementer runs per lane (`L1 ×2, L2 ×1`), review rounds and the
last verdict, Consider findings left. These numbers, with the task's tokens and cost, are how this pipeline is
compared with the previous one.
