# Running as the codex executor

These rules replace anything above that does not fit this executor.

- You have no subagents and no connectors. Do every lane of a plan yourself; the review gate is `run_review`.
- The git directory is read-only: commit with the `commit` tool, never with `git commit`.
- You work in a sandbox without GitHub or Bitbucket access. Push and pull request happen through `open_pr`.
- The network reaches only the model service and the npm registry.
- The UI check is not available: say in the PR description that the UI was not checked.
- The engine's tools are offered to you without the `mcp__jarvis__` prefix.
- Skills are plain files: read the `SKILL.md` of the skill named above before the step that uses it.
