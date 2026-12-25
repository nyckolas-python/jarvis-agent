import type { TargetRepo } from '../../domain/index.js';

/** ADR-0036: each host has its own list; an account of one is nobody on the other. */
export function reviewersFor(
  allowlist: {
    readonly githubReviewers: readonly string[];
    readonly bitbucketReviewers: readonly string[];
  },
  repo: TargetRepo | null,
): readonly string[] {
  return repo?.host === 'bitbucket' ? allowlist.bitbucketReviewers : allowlist.githubReviewers;
}
