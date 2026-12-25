import { Octokit } from '@octokit/rest';
import type {
  AttachmentResult,
  AttachmentUpload,
  CodeHost,
  CommentResult,
  CreatePullRequestInput,
  CreatePullRequestResult,
  FailedCheckLog,
  PullRequestDescription,
  RepoTarget,
} from '../../application/ports/code-host.js';
import type {
  CheckConclusion,
  CheckRun,
  CheckRunStatus,
  PullRequestComment,
  PullRequestReview,
  PullRequestSnapshot,
} from '../../domain/index.js';
import { latestByName } from '../../domain/index.js';
import { createRedactor } from '../config/redact.js';
import { CodeHostError } from './errors.js';

export interface GitHubCodeHostOptions {
  readonly token: string;
  readonly owner: string;
  readonly repo: string;
  /** Injectable for tests; defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** What the Connections screen shows for the GitHub row (ADM-08). T11 wraps this in a port. */
export interface GitHubConnectionStatus {
  readonly login: string;
  readonly repoAccess: boolean;
  readonly permissions: readonly string[];
  /** ISO-ish string from `github-authentication-token-expiration`, or null when the token never expires. */
  readonly expiresAt: string | null;
}

export interface ConnectionChecker {
  checkConnection(): Promise<GitHubConnectionStatus>;
}

const CHECK_STATUSES: readonly string[] = ['queued', 'in_progress', 'completed'];
const CONCLUSIONS: readonly string[] = [
  'success',
  'failure',
  'neutral',
  'cancelled',
  'skipped',
  'timed_out',
  'action_required',
  'stale',
];
/** The repo one Octokit call is about, in Octokit's own naming. */
interface Where {
  readonly owner: string;
  readonly repo: string;
}

const ACTIONS_APP_SLUG = 'github-actions';
const RERUNNABLE: readonly string[] = ['failure', 'timed_out'];
const RUN_ID = /\/actions\/runs\/(\d+)/;
const FAILED_CONCLUSIONS: readonly string[] = ['failure', 'timed_out'];
/** ADR-0022: what a fix round gets of a failed log. */
const LOG_TAIL_LINES = 200;
const LOG_TOTAL_BYTES = 200 * 1024;
/**
 * ADR-0014. GitHub documents no API for comment attachments; this is the endpoint its own web
 * UI posts to when an image is dropped into a PR body. It can change or start refusing tokens
 * without notice, which is why every failure here becomes `{ ok: false, reason }`.
 */
const UPLOADS_URL = 'https://uploads.github.com/user-attachments/assets';

interface RawUser {
  login: string;
  type?: string;
}
const isBot = (user: RawUser | null): boolean =>
  user !== null && (user.type === 'Bot' || user.login.endsWith('[bot]'));

function errorText(error: unknown): string {
  const data = JSON.stringify((error as { response?: { data?: unknown } } | null)?.response?.data);
  return `${error instanceof Error ? error.message : String(error)} ${data ?? ''}`;
}

function statusOf(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : null;
}

export class GitHubCodeHost implements CodeHost, ConnectionChecker {
  private readonly octokit: Octokit;
  private readonly owner: string;
  private readonly repo: string;
  private readonly redact: (text: string) => string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private cachedLogin: string | null = null;
  private readonly repositoryIds = new Map<string, number>();

  constructor(options: GitHubCodeHostOptions) {
    this.owner = options.owner;
    this.repo = options.repo;
    this.redact = createRedactor([options.token]);
    this.token = options.token;
    this.fetchImpl = options.fetch ?? fetch;
    this.octokit = new Octokit({
      auth: options.token,
      request: options.fetch ? { fetch: options.fetch } : {},
    });
  }

  /**
   * ADR-0012: `target` names the repo this call is about. The default repo stands in only when the
   * caller has no target — never as a fallback for one it failed to resolve, because a PR of the
   * same number in the default repo is a different pull request.
   */
  private where(target?: RepoTarget): { owner: string; repo: string } {
    if (target === undefined) return { owner: this.owner, repo: this.repo };
    return { owner: target.owner, repo: target.name };
  }

  async snapshot(prNumber: number, target?: RepoTarget): Promise<PullRequestSnapshot> {
    return this.guard(async () => {
      const where = this.where(target);
      const pr = await this.octokit.pulls.get({ ...where, pull_number: prNumber });
      const headSha = pr.data.head.sha;
      const [checks, reviews, comments] = await Promise.all([
        this.checksFor(where, headSha),
        this.reviewsFor(where, prNumber),
        this.commentsFor(where, prNumber),
      ]);
      const state =
        pr.data.merged_at !== null ? 'merged' : pr.data.state === 'closed' ? 'closed' : 'open';
      return { state, headSha, checks, reviews, comments };
    });
  }

  /** ADR-0018: the PR itself. `merged` is a state of its own here; GitHub reports it separately. */
  async describePullRequest(
    prNumber: number,
    target?: RepoTarget,
  ): Promise<PullRequestDescription> {
    return this.guard(async () => {
      const where = this.where(target);
      const { data } = await this.octokit.pulls.get({ ...where, pull_number: prNumber });
      const headRepo = {
        owner: data.head.repo?.owner.login ?? where.owner,
        name: data.head.repo?.name ?? where.repo,
      };
      return {
        number: data.number,
        title: data.title,
        body: data.body ?? '',
        author: data.user?.login ?? '',
        state: data.merged_at === null ? (data.state === 'closed' ? 'closed' : 'open') : 'merged',
        headRef: data.head.ref,
        headSha: data.head.sha,
        headRepo,
        fromFork:
          headRepo.owner.toLowerCase() !== where.owner.toLowerCase() ||
          headRepo.name.toLowerCase() !== where.repo.toLowerCase(),
      };
    });
  }

  /**
   * ADR-0018: a PR comment, posted only after the owner approved it. Like the attachment upload, a
   * refusal is a value: a check that walked the UI should not be lost because the comment bounced.
   */
  async postComment(prNumber: number, body: string, target?: RepoTarget): Promise<CommentResult> {
    const where = this.where(target);
    try {
      const { data } = await this.octokit.issues.createComment({
        ...where,
        issue_number: prNumber,
        body,
      });
      return { ok: true, url: data.html_url, id: data.id };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = statusOf(error);
      return {
        ok: false,
        reason: `GitHub refused the comment on ${where.owner}/${where.repo}#${prNumber}${status === undefined ? '' : ` (${String(status)})`}: ${this.redact(message)}`,
      };
    }
  }

  async editComment(
    _prNumber: number,
    commentId: number,
    body: string,
    target?: RepoTarget,
  ): Promise<CommentResult> {
    const where = this.where(target);
    try {
      const { data } = await this.octokit.issues.updateComment({
        ...where,
        comment_id: commentId,
        body,
      });
      return { ok: true, url: data.html_url, id: data.id };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = statusOf(error);
      return {
        ok: false,
        reason: `GitHub refused the edit of comment ${String(commentId)} on ${where.owner}/${where.repo}${status === undefined ? '' : ` (${String(status)})`}: ${this.redact(message)}`,
      };
    }
  }

  /**
   * ADR-0022. A refusal is a value, like the comment and the upload: the engine has already
   * pushed the branch by now and must be able to say so. An open PR for the head is returned
   * instead of a second one, also when GitHub says one exists only at the moment of creating.
   */
  async createPullRequest(
    input: CreatePullRequestInput,
    target?: RepoTarget,
  ): Promise<CreatePullRequestResult> {
    const where = this.where(target);
    const existing = async (): Promise<CreatePullRequestResult | null> => {
      const { data } = await this.octokit.pulls.list({
        ...where,
        head: `${where.owner}:${input.head}`,
        state: 'open',
        per_page: 1,
      });
      const found = data[0];
      return found === undefined
        ? null
        : { ok: true, number: found.number, url: found.html_url, created: false };
    };
    try {
      const open = await existing();
      if (open !== null) return open;
      try {
        const { data } = await this.octokit.pulls.create({
          ...where,
          head: input.head,
          base: input.base,
          title: input.title,
          body: input.body,
          draft: true,
        });
        return { ok: true, number: data.number, url: data.html_url, created: true };
      } catch (error) {
        if (statusOf(error) === 422 && /already exists/i.test(errorText(error))) {
          const raced = await existing();
          if (raced !== null) return raced;
        }
        throw error;
      }
    } catch (error) {
      const status = statusOf(error);
      return {
        ok: false,
        reason: `GitHub refused the pull request for ${where.owner}/${where.repo}${status === null ? '' : ` (${String(status)})`}: ${this.reasonOf(error)}`,
      };
    }
  }

  async hasCiWorkflow(branch: string, target?: RepoTarget): Promise<boolean> {
    return this.guard(async () => {
      const { owner, repo } = this.where(target);
      try {
        // `{+path}`: the directory's slash must stay a slash.
        const { data } = await this.octokit.request('GET /repos/{owner}/{repo}/contents/{+path}', {
          owner,
          repo,
          path: '.github/workflows',
          ref: branch,
        });
        return (
          Array.isArray(data) &&
          data.some((file) => file.type === 'file' && /\.ya?ml$/i.test(file.name))
        );
      } catch (error) {
        if ((error as { status?: number }).status === 404) return false;
        throw error;
      }
    });
  }

  /**
   * The first request of a `git push`: GitHub refuses it when the token may not push. The API's
   * `permissions.push` is the user's role, which a fine-grained token may not have.
   */
  async canPush(target?: RepoTarget): Promise<boolean> {
    const { owner, repo } = this.where(target);
    const credential = Buffer.from(`x-access-token:${this.token}`, 'utf8').toString('base64');
    const response = await this.fetchImpl(
      `https://github.com/${owner}/${repo}.git/info/refs?service=git-receive-pack`,
      { headers: { authorization: `Basic ${credential}` }, signal: AbortSignal.timeout(10_000) },
    );
    await response.body?.cancel();
    if (response.ok) return true;
    if ([401, 403, 404].includes(response.status)) return false;
    throw new CodeHostError(`GitHub answered HTTP ${response.status}`, response.status);
  }

  /**
   * ADR-0022. The failed checks of `headSha`, with the end of their logs when they are Actions
   * jobs (their check-run id is the job id). The text is whatever a test or a dependency printed,
   * so it is untrusted; the caller wraps it. A log that cannot be fetched is `null`, not an error.
   */
  async failedCheckLogs(
    _prNumber: number,
    headSha: string,
    target?: RepoTarget,
  ): Promise<readonly FailedCheckLog[]> {
    return this.guard(async () => {
      const { owner, repo } = this.where(target);
      const runs = await this.octokit.paginate(this.octokit.checks.listForRef, {
        owner,
        repo,
        ref: headSha,
        per_page: 100,
      });
      const failed = latestByName(runs).filter(
        (run) => run.conclusion !== null && FAILED_CONCLUSIONS.includes(run.conclusion),
      );
      let budget = LOG_TOTAL_BYTES;
      const out: FailedCheckLog[] = [];
      for (const run of failed) {
        let logTail: string | null = null;
        if (run.app?.slug === ACTIONS_APP_SLUG && budget > 0) {
          logTail = await this.jobLogTail(owner, repo, run.id, budget);
          if (logTail !== null) budget -= Buffer.byteLength(logTail);
        }
        out.push({
          name: run.name,
          conclusion: run.conclusion ?? 'failure',
          url: run.html_url ?? null,
          logTail,
        });
      }
      return out;
    });
  }

  private async jobLogTail(
    owner: string,
    repo: string,
    jobId: number,
    budget: number,
  ): Promise<string | null> {
    try {
      const { data } = await this.octokit.actions.downloadJobLogsForWorkflowRun({
        owner,
        repo,
        job_id: jobId,
      });
      const text = typeof data === 'string' ? data : String(data);
      const tail = text.replace(/\s+$/, '').split('\n').slice(-LOG_TAIL_LINES).join('\n');
      return tail.length > budget ? tail.slice(-budget) : tail;
    } catch {
      return null;
    }
  }

  async botLogin(): Promise<string> {
    if (this.cachedLogin !== null) return this.cachedLogin;
    const login = await this.guard(
      async () => (await this.octokit.users.getAuthenticated()).data.login,
    );
    this.cachedLogin = login;
    return login;
  }

  async rerunFailedChecks(_prNumber: number, headSha: string, target?: RepoTarget): Promise<void> {
    await this.guard(async () => {
      const { owner, repo } = this.where(target);
      const runs = await this.octokit.paginate(this.octokit.checks.listForRef, {
        owner,
        repo,
        ref: headSha,
        per_page: 100,
      });
      const runIds = new Set<number>();
      for (const run of runs) {
        if (run.app?.slug !== ACTIONS_APP_SLUG) continue;
        if (run.conclusion === null || !RERUNNABLE.includes(run.conclusion)) continue;
        const match = RUN_ID.exec(run.details_url ?? '');
        if (match?.[1]) runIds.add(Number(match[1]));
      }
      for (const runId of runIds) {
        await this.octokit.actions.reRunWorkflowFailedJobs({ owner, repo, run_id: runId });
      }
    });
  }

  async checkConnection(): Promise<GitHubConnectionStatus> {
    return this.guard(async () => {
      const { owner, repo } = this;
      const me = await this.octokit.users.getAuthenticated();
      const scopes = header(me.headers, 'x-oauth-scopes')
        ?.split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const expiresAt = header(me.headers, 'github-authentication-token-expiration') ?? null;

      let repoAccess = false;
      let repoPermissions: string[] = [];
      try {
        const info = await this.octokit.repos.get({ owner, repo });
        repoAccess = true;
        repoPermissions = Object.entries(info.data.permissions ?? {})
          .filter(([, granted]) => granted)
          .map(([name]) => name);
      } catch (error) {
        const status = statusOf(error);
        if (status !== 403 && status !== 404) throw error;
      }
      return {
        login: me.data.login,
        repoAccess,
        // Classic PATs list scopes; fine-grained PATs send none, so the repo permissions stand in.
        permissions: scopes && scopes.length > 0 ? scopes : repoPermissions,
        expiresAt,
      };
    });
  }

  private async checksFor(where: Where, ref: string): Promise<CheckRun[]> {
    const { owner, repo } = where;
    try {
      const runs = await this.octokit.paginate(this.octokit.checks.listForRef, {
        owner,
        repo,
        ref,
        per_page: 100,
      });
      return runs.map((run) => ({
        id: run.id,
        name: run.name,
        status: toStatus(run.status),
        conclusion: toConclusion(run.conclusion),
        ...(run.html_url ? { url: run.html_url } : {}),
      }));
    } catch (error) {
      // A fine-grained PAT without "Checks: read" gets 403; commit statuses need only "Commit statuses: read".
      if (statusOf(error) !== 403) throw error;
      return this.statusesFor(where, ref);
    }
  }

  private async statusesFor(where: Where, ref: string): Promise<CheckRun[]> {
    const { owner, repo } = where;
    const combined = await this.octokit.repos.getCombinedStatusForRef({
      owner,
      repo,
      ref,
      per_page: 100,
    });
    return combined.data.statuses.map((s) => ({
      id: s.id,
      name: s.context,
      status: s.state === 'pending' ? 'in_progress' : 'completed',
      conclusion: s.state === 'success' ? 'success' : s.state === 'pending' ? null : 'failure',
      ...(s.target_url ? { url: s.target_url } : {}),
    }));
  }

  /** Latest decisive review per reviewer: comment-only reviews do not change a verdict. */
  private async reviewsFor(where: Where, prNumber: number): Promise<PullRequestReview[]> {
    const { owner, repo } = where;
    const raw = await this.octokit.paginate(this.octokit.pulls.listReviews, {
      owner,
      repo,
      pull_number: prNumber,
      per_page: 100,
    });
    const latest = new Map<string, PullRequestReview>();
    for (const review of [...raw].sort((a, b) => a.id - b.id)) {
      const reviewer = review.user?.login;
      if (!reviewer) continue;
      const state =
        review.state === 'APPROVED'
          ? 'approved'
          : review.state === 'CHANGES_REQUESTED'
            ? 'changes_requested'
            : review.state === 'DISMISSED'
              ? 'pending'
              : null;
      if (state !== null) latest.set(reviewer.toLowerCase(), { id: review.id, reviewer, state });
    }
    return [...latest.values()];
  }

  private async commentsFor(where: Where, prNumber: number): Promise<PullRequestComment[]> {
    const { owner, repo } = where;
    const [issue, review] = await Promise.all([
      this.octokit.paginate(this.octokit.issues.listComments, {
        owner,
        repo,
        issue_number: prNumber,
        per_page: 100,
      }),
      this.octokit.paginate(this.octokit.pulls.listReviewComments, {
        owner,
        repo,
        pull_number: prNumber,
        per_page: 100,
      }),
    ]);
    const toComment =
      (source: 'issue' | 'review') =>
      (c: { id: number; user: RawUser | null; body?: string | null }) => ({
        id: `${source}:${c.id}`,
        author: c.user?.login ?? 'ghost',
        isBot: isBot(c.user),
        body: c.body ?? '',
      });
    return [...issue.map(toComment('issue')), ...review.map(toComment('review'))];
  }

  /**
   * ADR-0014. Uploads one image the way the GitHub web UI does and returns the
   * `github.com/user-attachments/assets/...` URL to embed in a PR body. Never throws: the caller
   * (and through it the agent) gets a reason and writes a plain line into the PR instead.
   */
  async uploadAttachment(upload: AttachmentUpload): Promise<AttachmentResult> {
    const owner = upload.repo?.owner ?? this.owner;
    const repo = upload.repo?.name ?? this.repo;
    let repositoryId: number;
    try {
      repositoryId = await this.repositoryId(owner, repo);
    } catch (error) {
      return { ok: false, reason: this.reasonOf(error) };
    }

    const url = new URL(UPLOADS_URL);
    url.searchParams.set('name', upload.name);
    url.searchParams.set('content_type', upload.contentType);
    url.searchParams.set('repository_id', String(repositoryId));

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: 'application/json',
          'content-type': upload.contentType,
        },
        body: upload.bytes,
      });
    } catch (error) {
      return { ok: false, reason: this.reasonOf(error) };
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      return {
        ok: false,
        reason: this.redact(
          `GitHub refused the upload with ${response.status}${body === '' ? '' : `: ${body.slice(0, 200)}`}. ` +
            'This endpoint is undocumented (ADR-0014); the token may not be accepted for it.',
        ),
      };
    }

    const parsed = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    const href = ['href', 'url', 'asset_url'].reduce<string | null>((found, key) => {
      if (found !== null) return found;
      const value = parsed?.[key];
      return typeof value === 'string' && value !== '' ? value : null;
    }, null);
    if (href === null) {
      return { ok: false, reason: 'GitHub accepted the upload but returned no asset URL.' };
    }
    return { ok: true, url: href };
  }

  private async repositoryId(owner: string, repo: string): Promise<number> {
    const key = `${owner}/${repo}`;
    const cached = this.repositoryIds.get(key);
    if (cached !== undefined) return cached;
    const { data } = await this.guard(() => this.octokit.repos.get({ owner, repo }));
    this.repositoryIds.set(key, data.id);
    return data.id;
  }

  private reasonOf(error: unknown): string {
    return this.redact(error instanceof Error ? error.message : String(error));
  }

  private async guard<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof CodeHostError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new CodeHostError(`GitHub request failed: ${this.redact(message)}`, statusOf(error));
    }
  }
}

function header(headers: Record<string, unknown>, name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function toStatus(value: string): CheckRunStatus {
  // `waiting`, `pending`, `requested` are queued variants for our purposes.
  return CHECK_STATUSES.includes(value) ? (value as CheckRunStatus) : 'queued';
}

function toConclusion(value: string | null): CheckConclusion | null {
  if (value === null) return null;
  return CONCLUSIONS.includes(value) ? (value as CheckConclusion) : 'neutral';
}
