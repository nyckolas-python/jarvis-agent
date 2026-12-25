/**
 * ADR-0036: an access token (`BITBUCKET_TOKEN` alone, sent as Bearer), or an Atlassian API token
 * with the account's email (`BITBUCKET_EMAIL`, sent as Basic).
 */
export interface BitbucketCredentials {
  readonly token: string;
  readonly email?: string;
}

/** The user git sends with the token; Bitbucket fixes it per token kind. */
export const gitUser = (c: BitbucketCredentials): string =>
  c.email === undefined ? 'x-token-auth' : 'x-bitbucket-api-token-auth';

const base64 = (value: string): string => Buffer.from(value, 'utf8').toString('base64');

export const gitAuthorization = (c: BitbucketCredentials): string =>
  `Basic ${base64(`${gitUser(c)}:${c.token}`)}`;

export const apiAuthorization = (c: BitbucketCredentials): string =>
  c.email === undefined ? `Bearer ${c.token}` : `Basic ${base64(`${c.email}:${c.token}`)}`;

/** Every form the token travels in, for redaction (SEC-04). */
export const secretsOf = (c: BitbucketCredentials): string[] => [
  c.token,
  base64(`${gitUser(c)}:${c.token}`),
  ...(c.email === undefined ? [] : [base64(`${c.email}:${c.token}`)]),
];

export const bitbucketGitUrl = (workspace: string, repo: string): string =>
  `https://bitbucket.org/${workspace}/${repo}.git`;
