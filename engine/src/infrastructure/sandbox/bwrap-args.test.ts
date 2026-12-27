import { describe, expect, it } from 'vitest';
import { assertAllowedMounts, assertNoSecrets, bwrapArgs, scopeArgs } from './bwrap-args.js';
import { protectedPaths } from './bwrap-sandbox.js';

const options = { nodeBinary: '/opt/node', forwarder: '/srv/forwarder.mjs', netDir: '/tmp/sbx-1' };
const request = { command: 'codex', args: ['app-server'], cwd: '/work', env: { LANG: 'C' } };

describe('sandbox arguments', () => {
  it('isolates every namespace and mounts only what is listed', () => {
    const args = bwrapArgs(request, [{ source: '/work', writable: true }], options);
    expect(args).toEqual(expect.arrayContaining(['--unshare-all', '--clearenv', '--new-session']));
    expect(args.join(' ')).toContain('--bind /work /work --remount-ro /');
    expect(args).not.toContain('/etc');
    expect(args.slice(-4)).toEqual([
      '/run/sandbox/node',
      '/run/sandbox/forwarder.mjs',
      'codex',
      'app-server',
    ]);
  });

  it.each([
    ['GITHUB_TOKEN', 'x'],
    ['GH_CONFIG_DIR', '/x'],
    ['GEMINI_API_KEY', 'x'],
    ['SSH_AUTH_SOCK', '/x'],
    ['REMOTE', 'ghp_abcdefghijklmnop1234'],
    ['REMOTE', 'https://user:pass@github.com/a/b'],
    ['REMOTE', 'https://sometoken@github.com/a/b'],
    ['OPENAI_KEY', 'x'],
    ['AUTH', 'sk-ant-abcdefghijklmnop1234'],
    ['AUTH', 'AIzaabcdefghijklmnopqrstuvwxyz012345'],
    ['AUTH', 'glpat-abcdefghijklmnop1234'],
  ])('refuses the variable %s=%s', (name, value) => {
    expect(() => assertNoSecrets({ [name]: value })).toThrow(name);
  });

  it('accepts ordinary variables', () => {
    expect(() => assertNoSecrets({ HOME: '/home/a', USER: 'a', PATH: '/usr/bin' })).not.toThrow();
  });

  const guarded = protectedPaths('/home/a', '/home/a/.jarvis');

  it.each([
    '/',
    '/home/a',
    '/home/a/.jarvis',
    '/home/a/.jarvis/tasks',
    '/home/a/.jarvis/.env',
    '/home/a/.ssh/id_ed25519',
    '/home/a/.git-credentials',
    '/etc',
  ])('refuses to mount %s', (source) => {
    expect(() => assertAllowedMounts([source], guarded)).toThrow(source);
  });

  it('accepts a task directory and a login directory', () => {
    const sources = ['/home/a/.jarvis/tasks/T-1', '/home/a/.codex'];
    expect(() => assertAllowedMounts(sources, guarded)).not.toThrow();
  });

  it('caps memory without swap, CPU and processes', () => {
    expect(scopeArgs({ memory: '1g', cpus: 1.5, pids: 512 })).toEqual(
      expect.arrayContaining(['MemoryMax=1G', 'MemorySwapMax=0', 'CPUQuota=150%', 'TasksMax=512']),
    );
  });
});
