import { randomBytes } from 'node:crypto';
import type { ModelRequest, ModelResult } from '../../application/ports/model-provider.js';

/** The most request text between two receipts: a longer cut cannot go unnoticed. */
export const RECEIPT_EVERY_CHARS = 4000;

const FIELD = 'receipts';
const PREAMBLE =
  'This request carries delivery receipts: lines of the form `[receipt: <code>]` placed through ' +
  'its whole length, the last one at its end. They are not part of the material, and one may ' +
  `split a long line. Return every code, in order, in the \`${FIELD}\` field of your answer.\n\n`;

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

function split(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > RECEIPT_EVERY_CHARS) {
    let cut = rest.lastIndexOf('\n', RECEIPT_EVERY_CHARS - 1) + 1;
    if (cut === 0) {
      cut = RECEIPT_EVERY_CHARS;
      // Never between the two halves of one character.
      if (/[\uD800-\uDBFF]/.test(rest.charAt(cut - 1))) cut -= 1;
    }
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  parts.push(rest);
  return parts;
}

/**
 * Nothing shows that a model got a whole request, so random codes are spread through it and the
 * answer has to return all of them.
 */
export function addReceipts(
  prompt: string,
  jsonSchema: ModelRequest['jsonSchema'],
): { prompt: string; jsonSchema: Record<string, unknown>; codes: readonly string[] } {
  const codes: string[] = [];
  const body = split(prompt).map((part) => {
    const code = randomBytes(4).toString('hex');
    codes.push(code);
    return `${part}${part.endsWith('\n') ? '' : '\n'}[receipt: ${code}]\n`;
  });
  const schema = record(jsonSchema);
  const required = Array.isArray(schema['required']) ? (schema['required'] as unknown[]) : [];
  return {
    prompt: PREAMBLE + body.join(''),
    jsonSchema: {
      ...schema,
      properties: {
        ...record(schema['properties']),
        [FIELD]: { type: 'array', items: { type: 'string' } },
      },
      required: [...required, FIELD],
    },
    codes,
  };
}

/** An answer that lacks a code is no answer; a complete one is handed on without the field. */
export function checkReceipts(result: ModelResult, codes: readonly string[]): ModelResult {
  if (result.status !== 'ok') return result;
  const { [FIELD]: returned, ...output } = record(result.output);
  const said = Array.isArray(returned) ? returned.map(String).join(' ') : '';
  const found = codes.filter((code) => said.includes(code)).length;
  if (found === codes.length) return { ...result, output };
  const detail = `the answer proves only ${found} of ${codes.length} parts of the request arrived`;
  return { status: 'malformed', detail, tokens: result.tokens };
}
