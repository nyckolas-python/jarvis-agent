import { describe, expect, it } from 'vitest';
import { addReceipts, checkReceipts, RECEIPT_EVERY_CHARS } from './receipts.js';

const schema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] };
const LINE = /\[receipt: [0-9a-f]{8}\]\n/;

describe('agy receipts', () => {
  it('places a code at least every 4000 characters and one after the end', () => {
    const prompt = `${'short line\n'.repeat(900)}${'y'.repeat(9000)}end`;

    const sent = addReceipts(prompt, schema);

    const parts = sent.prompt.slice(sent.prompt.indexOf('short line')).split(LINE);
    expect(parts.at(-1)).toBe('');
    expect(parts.every((part) => part.length <= RECEIPT_EVERY_CHARS + 1)).toBe(true);
    expect(parts.length - 1).toBe(sent.codes.length);
    expect(sent.prompt.trimEnd().endsWith(`[receipt: ${sent.codes.at(-1)}]`)).toBe(true);
    expect(parts.join('').replace(/\n/g, '')).toBe(prompt.replace(/\n/g, ''));
    expect(sent.jsonSchema['required']).toEqual(['text', 'receipts']);
  });

  it('hands on a complete answer without the field', () => {
    const output = { text: 'hi', receipts: ['aa', 'bb'] };
    const ok = { status: 'ok' as const, output, tokens: null };

    expect(checkReceipts(ok, ['aa', 'bb'])).toEqual({ ...ok, output: { text: 'hi' } });
    expect(checkReceipts(ok, ['aa', 'cc']).status).toBe('malformed');
    expect(checkReceipts({ ...ok, output: { text: 'hi' } }, ['aa']).status).toBe('malformed');
  });
});
