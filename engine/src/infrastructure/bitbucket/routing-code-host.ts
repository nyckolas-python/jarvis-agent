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
import type { PullRequestSnapshot } from '../../domain/index.js';

/** ADR-0036: sends each call to the host its repository lives on. No repository means GitHub. */
export class RoutingCodeHost implements CodeHost {
  constructor(
    private readonly github: CodeHost,
    private readonly bitbucket: CodeHost,
  ) {}

  private for(repo: RepoTarget | undefined): CodeHost {
    return repo?.host === 'bitbucket' ? this.bitbucket : this.github;
  }

  snapshot(prNumber: number, repo?: RepoTarget): Promise<PullRequestSnapshot> {
    return this.for(repo).snapshot(prNumber, repo);
  }
  botLogin(repo?: RepoTarget): Promise<string> {
    return this.for(repo).botLogin(repo);
  }
  rerunFailedChecks(prNumber: number, headSha: string, repo?: RepoTarget): Promise<void> {
    return this.for(repo).rerunFailedChecks(prNumber, headSha, repo);
  }
  uploadAttachment(upload: AttachmentUpload): Promise<AttachmentResult> {
    return this.for(upload.repo).uploadAttachment(upload);
  }
  describePullRequest(prNumber: number, repo?: RepoTarget): Promise<PullRequestDescription> {
    return this.for(repo).describePullRequest(prNumber, repo);
  }
  postComment(prNumber: number, body: string, repo?: RepoTarget): Promise<CommentResult> {
    return this.for(repo).postComment(prNumber, body, repo);
  }
  editComment(
    prNumber: number,
    commentId: number,
    body: string,
    repo?: RepoTarget,
  ): Promise<CommentResult> {
    return this.for(repo).editComment(prNumber, commentId, body, repo);
  }
  createPullRequest(
    input: CreatePullRequestInput,
    repo?: RepoTarget,
  ): Promise<CreatePullRequestResult> {
    return this.for(repo).createPullRequest(input, repo);
  }
  failedCheckLogs(
    prNumber: number,
    headSha: string,
    repo?: RepoTarget,
  ): Promise<readonly FailedCheckLog[]> {
    return this.for(repo).failedCheckLogs(prNumber, headSha, repo);
  }
  hasCiWorkflow(branch: string, repo?: RepoTarget): Promise<boolean> {
    return this.for(repo).hasCiWorkflow(branch, repo);
  }
  canPush(repo?: RepoTarget): Promise<boolean> {
    return this.for(repo).canPush(repo);
  }
}
