# ADR-0036: Bitbucket Cloud is a second code host

Status: accepted (2026-12-24). Extends ADR-0007, ADR-0012 and ADR-0022.

## Context

A repository the owner wants Jarvis to work on lives on Bitbucket Cloud. Jarvis assumed GitHub everywhere.

## Decision

- A repository carries an optional `host: 'bitbucket'` (absent means GitHub), stored in `tasks.target_repo_host`.
  It is enabled only by a `bitbucket:<workspace>/<repo>` entry of `repos.allow`; `allowOwnerRepos` does not apply.
- `infrastructure/bitbucket/BitbucketCodeHost` implements `CodeHost` with the built-in `fetch`;
  `RoutingCodeHost` picks the adapter per call. `infrastructure/bitbucket/**` is the only code that calls
  the Bitbucket API.
- Credentials are `BITBUCKET_TOKEN`, with `BITBUCKET_EMAIL` for an API token. Git gets them as ADR-0012 and
  ADR-0022 do for GitHub: an environment-reading helper in the clone, a per-process header for push.
- CI state is the commit statuses of any CI. Logs and re-run exist for Pipelines only, and a re-run starts a
  new pipeline with the same target. `bitbucket-pipelines.yml` on the base branch is the CI evidence for a skip.
- Reviewers are account uuids in `allowlist.bitbucketReviewers`, a list only the owner edits.
- `repos.baseBranches` maps a `repos.allow` entry (GitHub or Bitbucket) to that repo's base branch; a repo
  without one, and the default `repo.path` when no repo is named, use `repo.baseBranch`. It is read from the
  current config at each use, so an edit applies without a restart and an open PR keeps its base. A separate
  map leaves `repos.allow` a list of strings. Only the owner edits it.

## Consequences

- Not supported: Data Center, Bitbucket as `repo.path`, `ui_check` of a Bitbucket pull request, images in a
  pull request, the Connections page, a base branch per repository.
- An access token may be refused by `GET /2.0/user`; Jarvis's own comments are then dropped only because it
  is not on the reviewer list, so do not list its account there.
- The adapter is tested against a fake `fetch`; the first real run has to confirm the API's behaviour.
