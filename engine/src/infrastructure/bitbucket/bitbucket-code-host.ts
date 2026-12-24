import { createHash } from 'node:crypto';
import type {
  AttachmentResult,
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
  PullRequestComment,
  PullRequestReview,
  PullRequestSnapshot,
} from '../../domain/index.js';
import { createRedactor } from '../config/redact.js';
import { CodeHostError } from '../github/errors.js';
import {
  apiAuthorization,
  bitbucketGitUrl,
  gitAuthorization,
  secretsOf,
  type BitbucketCredentials,
} from './credentials.js';

const API = 'https://api.bitbucket.org/2.0';
const TIMEOUT_MS = 30_000;
const MAX_PAGES = 20;
const LOG_TAIL_LINES = 200;
const LOG_TOTAL_BYTES = 60_000;

interface Account {
  readonly uuid?: string;
  readonly type?: string;
}
interface Link {
  readonly links?: { readonly html?: { readonly href?: string } };
}
interface PullRequest extends Link {
  readonly id: number;
  readonly title?: string;
  readonly description?: string;
  readonly state: 'OPEN' | 'MERGED' | 'DECLINED' | 'SUPERSEDED';
  readonly author?: Account;
  readonly source: {
    readonly branch: { readonly name: string };
    readonly commit: { readonly hash: string } | null;
    readonly repository: { readonly full_name: string } | null;
  };
  readonly participants?: readonly {
    readonly user?: Account;
    readonly state?: 'approved' | 'changes_requested' | null;
  }[];
}
interface Comment extends Link {
  readonly id: number;
  readonly content?: { readonly raw?: string };
  readonly user?: Account;
  readonly deleted?: boolean;
  readonly pending?: boolean;
}
interface Status {
  readonly key: string;
  readonly name?: string;
  readonly state: 'SUCCESSFUL' | 'FAILED' | 'INPROGRESS' | 'STOPPED';
  readonly url?: string;
  readonly created_on?: string;
  readonly updated_on?: string;
}
interface Pipeline {
  readonly uuid: string;
  readonly build_number: number;
  readonly target?: { readonly commit?: { readonly hash?: string } };
}
interface Step {
  readonly uuid: string;
  readonly state?: { readonly result?: { readonly name?: string } };
}

/** A check is a commit status; the id changes whenever the status is written again. */
const numericId = (...parts: readonly string[]): number =>
  Number.parseInt(createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 12), 16);

const CONCLUSIONS: Record<Status['state'], CheckConclusion | null> = {
  SUCCESSFUL: 'success',
  FAILED: 'failure',
  STOPPED: 'cancelled',
  INPROGRESS: null,
};

/** The build number in the URL a Pipelines commit status links to; null for any other CI. */
function pipelineNumber(repo: RepoTarget, url: string | undefined): number | null {
  const prefix = `https://bitbucket.org/${repo.owner}/${repo.name}/`.toLowerCase();
  if (url === undefined || !url.toLowerCase().startsWith(prefix)) return null;
  const match = /(?:addon\/pipelines\/home#!|pipelines)\/results\/(\d+)/.exec(url);
  return match?.[1] ? Number(match[1]) : null;
}

/**
 * ADR-0036: the Bitbucket Cloud adapter of `CodeHost`. Every call names its repository; accounts
 * are identified by uuid, because display names are not unique.
 */
export class BitbucketCodeHost implements CodeHost {
  private readonly redact: (text: string) => string;
  private cachedLogin: string | null = null;

  constructor(
    private readonly credentials: BitbucketCredentials,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.redact = createRedactor(secretsOf(credentials));
  }

  async snapshot(prNumber: number, target?: RepoTarget): Promise<PullRequestSnapshot> {
    const base = this.base(target);
    const pr = await this.json<PullRequest>(`${base}/pullrequests/${prNumber}`);
    const headSha = await this.fullHash(base, pr);
    const [statuses, comments] = await Promise.all([
      this.statuses(base, headSha),
      this.all<Comment>(`${base}/pullrequests/${prNumber}/comments?pagelen=100`),
    ]);
    return {
      state: pr.state === 'OPEN' ? 'open' : pr.state === 'MERGED' ? 'merged' : 'closed',
      headSha,
      checks: statuses.map(({ name, status }): CheckRun => ({
        id: numericId(status.key, status.created_on ?? '', status.updated_on ?? ''),
        name,
        status: status.state === 'INPROGRESS' ? 'in_progress' : 'completed',
        conclusion: CONCLUSIONS[status.state] ?? null,
        ...(status.url ? { url: status.url } : {}),
      })),
      reviews: (pr.participants ?? []).flatMap((p): PullRequestReview[] =>
        p.state && p.user?.uuid
          ? [{ id: numericId(p.user.uuid), reviewer: p.user.uuid, state: p.state }]
          : [],
      ),
      comments: comments
        .filter((c) => c.deleted !== true && c.pending !== true)
        .map((c): PullRequestComment => ({
          id: `bb:${c.id}`,
          author: c.user?.uuid ?? 'ghost',
          isBot: c.user?.type === 'app_user',
          body: c.content?.raw ?? '',
        })),
    };
  }

  /**
   * An access token is not a user and may be refused here. The empty login then matches nobody, and
   * Jarvis's own comments are dropped for not being on the reviewer list.
   */
  async botLogin(): Promise<string> {
    if (this.cachedLogin !== null) return this.cachedLogin;
    try {
      this.cachedLogin = (await this.json<Account>(`${API}/user`)).uuid ?? '';
    } catch (error) {
      const status = error instanceof CodeHostError ? error.status : null;
      if (status !== 401 && status !== 403) throw error;
      this.cachedLogin = '';
    }
    return this.cachedLogin;
  }

  async describePullRequest(
    prNumber: number,
    target?: RepoTarget,
  ): Promise<PullRequestDescription> {
    const base = this.base(target);
    const pr = await this.json<PullRequest>(`${base}/pullrequests/${prNumber}`);
    const own = `${target!.owner}/${target!.name}`;
    const full = pr.source.repository?.full_name ?? own;
    const [owner = target!.owner, name = target!.name] = full.split('/');
    return {
      number: pr.id,
      title: pr.title ?? '',
      body: pr.description ?? '',
      author: pr.author?.uuid ?? '',
      state: pr.state === 'OPEN' ? 'open' : pr.state === 'MERGED' ? 'merged' : 'closed',
      headRef: pr.source.branch.name,
      headSha: await this.fullHash(base, pr),
      headRepo: { owner, name, host: 'bitbucket' },
      fromFork: full.toLowerCase() !== own.toLowerCase(),
    };
  }

  async createPullRequest(
    input: CreatePullRequestInput,
    target?: RepoTarget,
  ): Promise<CreatePullRequestResult> {
    try {
      const base = this.base(target);
      const full = `${target!.owner}/${target!.name}`.toLowerCase();
      const existing = async (): Promise<CreatePullRequestResult | null> => {
        const query = `source.branch.name=${JSON.stringify(input.head)} AND state="OPEN"`;
        const found = (
          await this.all<PullRequest>(`${base}/pullrequests?q=${encodeURIComponent(query)}`)
        ).find((pr) => pr.source.repository?.full_name.toLowerCase() === full);
        return found === undefined ? null : this.opened(found, false);
      };
      const open = await existing();
      if (open !== null) return open;
      try {
        const pr = await this.json<PullRequest>(`${base}/pullrequests`, 'POST', {
          title: input.title,
          description: input.body,
          draft: true,
          source: { branch: { name: input.head } },
          destination: { branch: { name: input.base } },
        });
        return this.opened(pr, true);
      } catch (error) {
        const raced = await existing();
        if (raced !== null) return raced;
        throw error;
      }
    } catch (error) {
      return { ok: false, reason: this.reasonOf(error) };
    }
  }

  postComment(prNumber: number, body: string, target?: RepoTarget): Promise<CommentResult> {
    return this.writeComment(`pullrequests/${prNumber}/comments`, 'POST', body, target);
  }

  editComment(
    prNumber: number,
    commentId: number,
    body: string,
    target?: RepoTarget,
  ): Promise<CommentResult> {
    return this.writeComment(`pullrequests/${prNumber}/comments/${commentId}`, 'PUT', body, target);
  }

  uploadAttachment(): Promise<AttachmentResult> {
    return Promise.resolve({
      ok: false,
      reason: 'Bitbucket has no API for images inside a pull request description',
    });
  }

  async failedCheckLogs(
    _prNumber: number,
    headSha: string,
    target?: RepoTarget,
  ): Promise<readonly FailedCheckLog[]> {
    const base = this.base(target);
    const failed = (await this.statuses(base, headSha)).filter(
      ({ status }) => status.state === 'FAILED' || status.state === 'STOPPED',
    );
    if (failed.length === 0) return [];
    let budget = LOG_TOTAL_BYTES;
    const out: FailedCheckLog[] = [];
    for (const { name, status } of failed) {
      let logTail: string | null = null;
      const build = pipelineNumber(target!, status.url);
      if (build !== null && budget > 0) {
        logTail = await this.pipelineLogTail(base, headSha, build, budget);
        if (logTail !== null) budget -= Buffer.byteLength(logTail);
      }
      out.push({
        name,
        conclusion: CONCLUSIONS[status.state] ?? 'failure',
        url: status.url ?? null,
        logTail,
      });
    }
    return out;
  }

  /** Bitbucket cannot re-run only the failed steps, so a new pipeline runs the same target. */
  async rerunFailedChecks(_prNumber: number, headSha: string, target?: RepoTarget): Promise<void> {
    const base = this.base(target);
    const builds = new Set<number>();
    for (const { status } of await this.statuses(base, headSha)) {
      if (status.state !== 'FAILED' && status.state !== 'STOPPED') continue;
      const build = pipelineNumber(target!, status.url);
      if (build !== null) builds.add(build);
    }
    for (const build of builds) {
      const pipeline = await this.pipeline(base, headSha, build);
      if (pipeline?.target === undefined) continue;
      await this.json(`${base}/pipelines`, 'POST', { target: pipeline.target });
    }
  }

  async hasCiWorkflow(branch: string, target?: RepoTarget): Promise<boolean> {
    const base = this.base(target);
    // `src/{ref}/{path}` cannot tell where a ref with a slash ends, so the branch is resolved first.
    const path = branch.split('/').map(encodeURIComponent).join('/');
    const ref = await this.json<{ target: { hash: string } }>(`${base}/refs/branches/${path}`);
    try {
      await this.json(`${base}/src/${ref.target.hash}/bitbucket-pipelines.yml?format=meta`);
      return true;
    } catch (error) {
      if (error instanceof CodeHostError && error.status === 404) return false;
      throw error;
    }
  }

  /** The same question `git push` asks first, so it is answered for either kind of token. */
  async canPush(target?: RepoTarget): Promise<boolean> {
    this.base(target);
    const response = await this.fetchImpl(
      `${bitbucketGitUrl(target!.owner, target!.name)}/info/refs?service=git-receive-pack`,
      {
        headers: { authorization: gitAuthorization(this.credentials) },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    await response.body?.cancel();
    if (response.ok) return true;
    if ([401, 403, 404].includes(response.status)) return false;
    throw new CodeHostError(`Bitbucket answered HTTP ${response.status}`, response.status);
  }

  private base(target: RepoTarget | undefined): string {
    if (target === undefined) throw new CodeHostError('no Bitbucket repository was named', null);
    return `${API}/repositories/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}`;
  }

  private opened(pr: PullRequest, created: boolean): CreatePullRequestResult {
    return { ok: true, number: pr.id, url: pr.links?.html?.href ?? '', created };
  }

  private async writeComment(
    path: string,
    method: 'POST' | 'PUT',
    body: string,
    target: RepoTarget | undefined,
  ): Promise<CommentResult> {
    try {
      const comment = await this.json<Comment>(`${this.base(target)}/${path}`, method, {
        content: { raw: body },
      });
      return { ok: true, id: comment.id, url: comment.links?.html?.href ?? '' };
    } catch (error) {
      return { ok: false, reason: this.reasonOf(error) };
    }
  }

  /** Pull requests carry a shortened hash; statuses and the watcher need the whole one. */
  private async fullHash(base: string, pr: PullRequest): Promise<string> {
    const short = pr.source.commit?.hash;
    if (short === undefined) {
      throw new CodeHostError(`Bitbucket gave no head commit for pull request ${pr.id}`, null);
    }
    if (short.length === 40) return short;
    return (await this.json<{ hash: string }>(`${base}/commit/${short}`)).hash;
  }

  /** Commit statuses, each under a name of its own so none hides another. */
  private async statuses(base: string, sha: string): Promise<{ name: string; status: Status }[]> {
    const raw = await this.all<Status>(`${base}/commit/${sha}/statuses?pagelen=100`);
    const names = raw.map((status) => status.name || status.key);
    return raw.map((status, i) => ({
      name:
        names.indexOf(names[i]!) === names.lastIndexOf(names[i]!)
          ? names[i]!
          : `${names[i]!} (${status.key})`,
      status,
    }));
  }

  private async pipeline(base: string, sha: string, build: number): Promise<Pipeline | null> {
    const { values } = await this.json<{ values: Pipeline[] }>(
      `${base}/pipelines?sort=-created_on&pagelen=100`,
    );
    return values.find((p) => p.build_number === build && p.target?.commit?.hash === sha) ?? null;
  }

  private async pipelineLogTail(
    base: string,
    sha: string,
    build: number,
    budget: number,
  ): Promise<string | null> {
    try {
      const pipeline = await this.pipeline(base, sha, build);
      if (pipeline === null) return null;
      const steps = `${base}/pipelines/${encodeURIComponent(pipeline.uuid)}/steps`;
      const failed = (await this.all<Step>(`${steps}/`)).find((step) =>
        ['FAILED', 'ERROR', 'STOPPED'].includes(step.state?.result?.name ?? ''),
      );
      if (failed === undefined) return null;
      const response = await this.send(`${steps}/${encodeURIComponent(failed.uuid)}/log`);
      const text = this.redact(await response.text());
      return text.replace(/\s+$/, '').split('\n').slice(-LOG_TAIL_LINES).join('\n').slice(-budget);
    } catch {
      return null;
    }
  }

  private async all<T>(url: string): Promise<T[]> {
    const out: T[] = [];
    let next: string | undefined = url;
    for (let page = 0; next !== undefined && page < MAX_PAGES; page++) {
      const body: { values: T[]; next?: string } = await this.json(next);
      out.push(...body.values);
      // The token only ever follows a link back to the API it was made for.
      next = body.next?.startsWith(`${API}/`) ? body.next : undefined;
    }
    return out;
  }

  private async json<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await this.send(url, method, body);
    try {
      return (await response.json()) as T;
    } catch {
      throw new CodeHostError('Bitbucket answered something that is not JSON', response.status);
    }
  }

  private async send(url: string, method = 'GET', body?: unknown): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          authorization: apiAuthorization(this.credentials),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new CodeHostError(`Bitbucket request failed: ${this.reasonOf(error)}`, null);
    }
    if (response.ok) return response;
    const detail = this.redact(await response.text().catch(() => '')).slice(0, 300);
    throw new CodeHostError(
      `Bitbucket request failed with HTTP ${response.status}${detail === '' ? '' : `: ${detail}`}`,
      response.status,
    );
  }

  private reasonOf(error: unknown): string {
    return this.redact(error instanceof Error ? error.message : String(error));
  }
}
