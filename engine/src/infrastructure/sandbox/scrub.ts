/** A foreign CLI can read its own login file, so anything it says may carry a piece of it. */
const TOKEN_LIKE: readonly RegExp[] = [
  /eyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*/g,
  /\b(?:sk|rt|sess)[-_][\w.-]{16,}/g,
  // Google access and refresh tokens.
  /\bya29\.[\w.-]+/g,
  /\b1\/\/[\w-]{20,}/g,
  // A long opaque string with both cases and a digit; commit hashes and paths do not match.
  /\b(?=[\w-]*[a-z])(?=[\w-]*[A-Z])(?=[\w-]*\d)[\w-]{48,}/g,
];

export const scrub = (text: string): string =>
  TOKEN_LIKE.reduce((out, pattern) => out.replace(pattern, '[redacted]'), text);

export function scrubDeep(value: unknown): unknown {
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map(scrubDeep);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k), scrubDeep(v)]));
}
