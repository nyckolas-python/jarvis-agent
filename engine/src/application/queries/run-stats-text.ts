const MASK = '[masked]';

/**
 * Token shapes masked in the free text the run statistics return (ADR-0034). Heuristic on purpose:
 * the real guard is that owner messages and tool payloads are never loaded at all.
 */
const SECRET_SHAPES: readonly RegExp[] = [
  /ATATT3[A-Za-z0-9_=-]{20,}/g,
  /ATCTT3[A-Za-z0-9_=-]{20,}/g,
  /github_pat_[A-Za-z0-9_]{10,}/g,
  /gh[pousr]_[A-Za-z0-9]{10,}/g,
  /xox[abpr]-[A-Za-z0-9-]{10,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // Any long key-like run with a digit in it (keys, JWT parts, full SHAs); a path is cut by its `/`.
  /(?=[A-Za-z+=_-]*[0-9])[A-Za-z0-9+=_-]{40,}/g,
];

/** One line, secrets masked, at most `max` characters (an ellipsis marks a cut). */
export function statText(value: string, max: number): string {
  let text = value.replace(/\s+/g, ' ').trim();
  for (const shape of SECRET_SHAPES) text = text.replace(shape, MASK);
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export const statTextOrNull = (value: string | null | undefined, max: number): string | null =>
  value === null || value === undefined || value === '' ? null : statText(value, max);

const HOUR_MS = 3_600_000;

/** Hours between two times, to 0.1. */
export const hoursBetween = (from: string, to: string): number =>
  roundHours((Date.parse(to) - Date.parse(from)) / HOUR_MS);

export const roundHours = (hours: number): number => Math.max(0, Math.round(hours * 10) / 10);
export const roundUsd = (usd: number): number => Math.round(usd * 100) / 100;

/** Text limits of the returned free-text fields. */
export const TEXT_LIMITS = { title: 80, question: 200, error: 160, reason: 120 } as const;
