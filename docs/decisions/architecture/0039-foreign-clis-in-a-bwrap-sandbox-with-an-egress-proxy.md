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

## Amendment 2026-12-28: the `agy` reviewer and instruction files

- `agy` gets its token file and the empty session marker, read-only, and a `DBUS_SESSION_BUS_ADDRESS` with
  nothing behind it: without one it looks for another token file. No real bus and no other part of
  `~/.gemini` are mounted.
- The repository copy is read-only, because `agy --print` writes files without asking. An answer with
  `denied_actions`, without `structured_output` or with a status other than `SUCCESS` is never a pass.
- A renewal runs `agy usage` with a writable copy of the token and no repository; the engine then replaces
  the owner's file in one step, without reading it.
- `codex` and `agy` read `AGENTS.md` and similar files of the reviewed tree (`project_doc_max_bytes=0` is
  gone). The owner accepts that the branch can instruct its reviewer. An untracked `AGENTS.md` of the clone
  root is added to the copy.
- `open_pr` pushes a change to `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.agents/`, `.agent/` or `.gemini/`
  only with the owner's permission for that content, compared with a fresh fetch of the remote base.
- Accepted risk: `agy` can read its own token; hostile text could make it send it to an allowed host.

## Amendment 2027-01-01: delivery of the `agy` request

- The request goes to `agy` on stdin as one `--input-format stream-json` message, never as an argument and
  no longer as a file the model is asked to read.
- Random codes are placed at least every 4000 characters of the request and after its end. An answer that
  does not return all of them is `malformed`, so it never makes a round pass. This proves that every part
  reached the model's context, not that the model weighed every line.
- Where an instruction file is a link, it is resolved as the filesystem does it, for the base and the
  branch separately; every link passed on the way needs the same permission as the target.

## Consequences

- Allowed hosts remain a way to send code out; the proxy does not read TLS.
- Sandboxes are counted in `user-1000.slice`, not in `jarvis.slice`. Keeping them there needs
  `Delegate=yes` on the engine unit, a server change.
- The `agy` allowlist is proven for `agy usage` only. A model request is confirmed by hand with
  `pnpm --filter @jarvis/engine agy:probe` before the adapter is relied on.
- A CLI's own sandbox cannot start inside `bwrap`; adapters must turn it off.
- Tests with a real `bwrap` are skipped where user namespaces or a user systemd are missing.
  `pnpm --filter @jarvis/engine sandbox:check` proves the isolation on a given machine.

## Confirmation

`engine/src/infrastructure/sandbox/*.test.ts` and `sandbox:check`.

## Amendment 2027-01-02: `codex` as a task executor

- One `codex app-server` per run inside the sandbox, `approvalPolicy: untrusted`, codex's own sandbox off.
- Mounts: the worktree (read-only for research), the task's artifacts, read-only git directories, the
  session folder. Every `.codex/` of the tree is masked. Hosts: the model and login services and
  `registry.npmjs.org`. No GitHub or Bitbucket token and no Jarvis token enter the sandbox.
- Commits are made by the engine on a `commit` tool call, with hooks disabled.
- Deny rules are applied by the engine to approval requests; everything else that codex asks becomes a
  permission card, an unknown request is declined.
- Check commands of a codex task run in the sandbox, so checks that need Docker do not work for it.
- Codex tasks get no UI check.

Weaker than `claude`, accepted by the owner with the spec:

- Read commands (`cat`, `ls`, `git log`, `sed -n` and the like) run without a card: the model can read
  everything mounted, including its `auth.json`, which is mounted writable so the login can be renewed.
- There is no separate network approval; the host allowlist is the only limit, and allowed hosts are a
  way to send code out.
- No spending cap and no turn cap; the run timeout and the daily limits remain.
- `app-server` and `dynamicTools` are experimental.

## Amendment 2027-01-02: `agy` as a task executor

- A task run is one `agy acp` (ACP over stdio) inside the sandbox. Writable: the worktree (read-only for
  research), the task's artifacts and a per-task state folder (`~/.jarvis/agy-sessions/<task>`). The git
  directory is read-only; commits go through an engine tool with hooks disabled.
- Engine tools reach `agy` through a stdio MCP bridge that talks to the engine over a unix socket.
- `settings.json` sets `toolPermission: "strict"` and is mounted read-only. In that mode `agy` 1.6.4 asks
  before reads, writes, commands and MCP calls. The engine answers: deny rules first, then reads and changes
  inside the worktree and artifacts and calls to its own tools are accepted, the rest raises a card.
- Only verified CLI versions (`1.6.4`) are selectable; the ACP handshake is checked again.
- `.agents`, `.agent`, `_agents` and `.gemini` in the worktree are masked with empty folders, because hooks
  and MCP configs there run commands without asking.
- The token is a per-task copy, refreshed before each run and removed after it. The executor's hosts do not
  include `www.googleapis.com`; the registry `registry.npmjs.org` is allowed.

Weaker than `claude`, accepted by the owner:

- The permission gate depends on `agy` honouring its own setting. If it does not, only the sandbox is left.
- A customization folder that `agy` creates in a subfolder during a run can execute without a card.
- Web search and model requests need no card.
- A command the owner allows can read the token copy and send it to an allowed host.
- No USD cap and no turn cap: the run timeout and the daily token budget are the limits.
- No UI check; check commands run in the sandbox, so repositories that need Docker stay on `claude`.
- The quota-exhausted path is tested against a fake only.

## Amendment 2027-01-02: the agy usage report no longer blocks

`agy usage` once reported an exhausted weekly quota while requests still passed (the cause could not be
reproduced). The report is now only shown; a run or a review is recorded as out of quota when its own request
fails and the report or the error text says so.
