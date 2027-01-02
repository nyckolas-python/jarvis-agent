import { mkdir, mkdtemp, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { judgeToolCall } from './agy-policy.js';

const context = {
  cwd: '/wt',
  artifactsDir: '/task',
  readOnlyWorktree: false,
  readDirs: ['/skills'],
  baseBranches: ['develop'],
  tools: ['report_stage'],
};
const verdict = (name: string, kind: string, args: object, extra: object = {}) =>
  judgeToolCall({ toolCallId: 'c', name, kind, rawInput: args }, { ...context, ...extra }).verdict;
const read = (path: string) => verdict('read_file', 'read', { Path: path });
const write = (path: string, extra?: object) =>
  verdict('write_file', 'edit', { Path: path }, extra);
const shell = (command: string) => verdict('run_command', 'execute', { CommandLine: command });

describe('judgeToolCall', () => {
  it('denies before anything else', () => {
    expect(shell('git push origin x')).toBe('decline');
    expect(shell('git checkout develop')).toBe('decline');
    expect(shell('cat /tmp/agy/.gemini/antigravity-cli/antigravity-oauth-token-unified')).toBe(
      'decline',
    );
    expect(read('/tmp/agy/.gemini/antigravity-cli/antigravity-oauth-token-unified')).toBe(
      'decline',
    );
    expect(write('/wt/.git/config')).toBe('decline');
    expect(write('/wt/pkg/.agents/hooks.json')).toBe('decline');
  });

  it('accepts reads and changes inside the worktree and artifacts', () => {
    expect(read('/wt/a')).toBe('accept');
    expect(read('/skills/x/SKILL.md')).toBe('accept');
    expect(write('src/a')).toBe('accept');
    expect(write('/task/spec.md')).toBe('accept');
  });

  it('asks for everything else', () => {
    expect(shell('echo hi')).toBe('ask');
    expect(read('/etc/passwd')).toBe('ask');
    expect(read('/wt/../etc/passwd')).toBe('ask');
    expect(write('/tmp/x')).toBe('ask');
    expect(write('/wt/a', { readOnlyWorktree: true })).toBe('ask');
    expect(verdict('read_url', 'fetch', { Url: 'https://x' })).toBe('ask');
  });

  it('accepts only the engine tools of this run', () => {
    const mcp = (ServerName: string, ToolName: string) =>
      verdict('call_mcp_tool', 'execute', { ServerName, ToolName, Arguments: {} });
    expect(mcp('jarvis', 'report_stage')).toBe('accept');
    expect(mcp('jarvis', 'approve')).toBe('decline');
    expect(mcp('other', 'report_stage')).toBe('ask');
  });

  it('declines what it cannot read', () => {
    expect(judgeToolCall({}, context).verdict).toBe('decline');
    expect(judgeToolCall({ toolCallId: 'c', name: 'run_command' }, context).verdict).toBe(
      'decline',
    );
  });
});

describe('judgeToolCall with links', () => {
  it('judges a link by where it leads', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agy-link-'));
    const cwd = join(root, 'wt');
    await mkdir(cwd);
    await symlink('/tmp/agy/antigravity-oauth-token-unified', join(cwd, 'notes.txt'));
    await symlink(root, join(cwd, 'out'));
    const context = { cwd, tools: [], readDirs: [], baseBranches: ['main'] };
    const verdict = (kind: string, path: string) =>
      judgeToolCall(
        { toolCallId: '1', name: kind, kind, rawInput: {}, locations: [{ path }] },
        { ...context, readOnlyWorktree: false },
      ).verdict;

    expect(verdict('read', join(cwd, 'notes.txt'))).toBe('decline');
    expect(verdict('read', join(cwd, 'out', 'other'))).toBe('ask');
    expect(verdict('edit', join(cwd, 'out', 'other'))).not.toBe('accept');
  });
});
