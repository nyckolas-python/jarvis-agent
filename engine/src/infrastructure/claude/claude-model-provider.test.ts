import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeModelProvider, readAnswer } from './claude-model-provider.js';

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'jarvis-provider-'));
  await mkdir(join(dir, 'settings'));
  await writeFile(
    join(dir, 'settings', 'worker.json'),
    JSON.stringify({ permissions: { deny: ['Read(~/.jarvis/.env)'] } }),
  );
});
afterAll(() => rm(dir, { recursive: true, force: true }));

/** A stand-in for `claude` (ADR-0011): records how it was started, then runs `body`. */
async function provider(body: string) {
  const binary = join(dir, 'claude');
  await writeFile(
    binary,
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(join(dir, 'seen.json'))}, JSON.stringify({
  argv: process.argv.slice(2), env: Object.keys(process.env), stdin: fs.readFileSync(0, 'utf8'),
}));
${body}
`,
  );
  await chmod(binary, 0o755);
  return new ClaudeModelProvider({
    binary,
    agentDir: dir,
    attachmentsDir: '/home/o/.jarvis/attachments',
    envSource: { PATH: process.env['PATH'], ANTHROPIC_API_KEY: 'x', GITHUB_TOKEN: 'y' },
    redact: (text) => text,
  });
}

const request = () => ({
  cwd: dir,
  prompt: 'review this',
  jsonSchema: { type: 'object' },
  model: 'opus',
  timeoutMs: 10_000,
});

const usage = { input_tokens: 3, output_tokens: 4 };

describe('ClaudeModelProvider', () => {
  it('starts a reviewer with read tools only, no MCP, no API key and the secret denies', async () => {
    const claude = await provider(
      `console.log(${JSON.stringify(JSON.stringify({ structured_output: { a: 1 }, usage }))});`,
    );

    expect(await claude.run(request())).toEqual({
      status: 'ok',
      output: { a: 1 },
      tokens: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 },
    });

    const seen = JSON.parse(await readFile(join(dir, 'seen.json'), 'utf8')) as {
      argv: string[];
      env: string[];
      stdin: string;
    };
    const after = (flag: string) => seen.argv[seen.argv.indexOf(flag) + 1];
    expect(seen.stdin).toBe('review this');
    expect(after('--tools')).toBe('Read,Glob,Grep');
    expect(seen.argv).toEqual(expect.arrayContaining(['--restricted', '--strict-mcp-config']));
    expect(seen.argv).not.toContain('--mcp-config');
    expect(seen.argv).not.toContain('--permission-prompt-tool');
    expect(JSON.parse(after('--settings') ?? '')).toEqual({
      permissions: {
        deny: [
          'Read(~/.jarvis/.env)',
          'Edit(//home/o/.jarvis/attachments/**)',
          'Write(//home/o/.jarvis/attachments/**)',
        ],
      },
    });
    expect(seen.env).not.toContain('ANTHROPIC_API_KEY');
    expect(seen.env).not.toContain('GITHUB_TOKEN');
  });

  it('kills a reviewer that does not answer in time', async () => {
    const claude = await provider('setTimeout(() => {}, 60_000);');
    expect(await claude.run({ ...request(), timeoutMs: 500 })).toMatchObject({
      status: 'timeout',
      tokens: null,
    });
  });

  it.each([
    ['not_logged_in', 'Not logged in · Please run /login'],
    ['quota', "You've hit your usage limit"],
    ['unavailable', 'API Error: 529 overloaded'],
  ])('classifies %s', (status, result) => {
    const line = JSON.stringify({ is_error: true, result, usage });
    expect(readAnswer(line, '')).toMatchObject({ status });
  });

  it('reports when the quota resets', () => {
    const line = JSON.stringify({ is_error: true, result: "You've hit your limit · resets 3pm" });
    expect(readAnswer(line, '')).toMatchObject({ status: 'quota', resetsAt: '3pm' });
  });

  it('calls an answer without structured output malformed', () => {
    expect(readAnswer(JSON.stringify({ result: 'looks fine' }), '')).toMatchObject({
      status: 'malformed',
      tokens: null,
    });
  });
});
