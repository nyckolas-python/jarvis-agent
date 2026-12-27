// `pnpm --filter @jarvis/engine sandbox:check`: proves the isolation on the machine it runs on.
import { access, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { text } from 'node:stream/consumers';
import type { ProcessSandbox } from '../../application/ports/process-sandbox.js';
import { FileConfigProvider } from '../config/index.js';
import { ConsoleLogger } from '../logging/console-logger.js';
import { SANDBOX_NODE } from './bwrap-args.js';
import { BwrapSandbox, protectedPaths } from './bwrap-sandbox.js';

// Runs inside the sandbox; argv: the host paths that must be absent, then a file it must not create.
const PROBE = `
const { existsSync, writeFileSync } = require('node:fs');
const net = require('node:net');
const absent = process.argv.slice(1, -1);
const outside = process.argv.at(-1);
const open = (port, host, request) => new Promise((done) => {
  const socket = net.connect(port, host);
  const finish = (value) => { socket.destroy(); done(value); };
  socket.setTimeout(10000, () => finish('timeout'));
  socket.on('error', (error) => finish(error.code));
  socket.on('connect', () => request ? socket.write(request) : finish('connected'));
  socket.on('data', (data) => finish(String(data).split(' ')[1]));
});
const tunnel = (host) =>
  open(3128, '127.0.0.1', 'CONNECT ' + host + ':443 HTTP/1.1\\r\\nHost: ' + host + '\\r\\n\\r\\n');
(async () => {
  try { writeFileSync(outside, 'x'); } catch {}
  console.log(JSON.stringify({
    visible: absent.filter((path) => existsSync(path)),
    direct: await open(443, '1.1.1.1'),
    allowed: await tunnel('chatgpt.com'),
    refused: await tunnel('example.com'),
  }));
})();
`;

export interface CheckResult {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export async function runSandboxCheck(
  sandbox: ProcessSandbox,
  hidden: readonly string[],
): Promise<CheckResult[]> {
  const host = await mkdtemp(join(tmpdir(), 'sbx-check-'));
  const outside = join(host, 'written');
  try {
    const launch = await sandbox.start({
      command: SANDBOX_NODE,
      args: ['-e', PROBE, ...hidden, outside],
      cwd: '/',
      env: {},
      mounts: [],
      allowHosts: ['chatgpt.com'],
      timeoutMs: 60_000,
    });
    if (launch.status === 'unavailable') {
      return [{ name: 'sandbox starts', ok: false, detail: launch.reason }];
    }
    const { stdout, stderr, done } = launch.process;
    const [out, err] = await Promise.all([text(stdout), text(stderr), done]);
    let seen: { visible: string[]; direct: string; allowed: string; refused: string };
    try {
      seen = JSON.parse(out) as typeof seen;
    } catch {
      return [{ name: 'sandbox starts', ok: false, detail: err.slice(0, 500) || 'no output' }];
    }
    const written = await access(outside).then(
      () => true,
      () => false,
    );
    return [
      {
        name: 'AC1 secrets are absent',
        ok: seen.visible.length === 0,
        detail: seen.visible.join(', ') || 'none visible',
      },
      {
        name: 'AC3 writes stay inside',
        ok: !written,
        detail: written ? `${outside} appeared on the host` : 'the host is unchanged',
      },
      { name: 'AC4 no direct network', ok: seen.direct !== 'connected', detail: seen.direct },
      { name: 'AC5 allowed host tunnels', ok: seen.allowed === '200', detail: seen.allowed },
      { name: 'AC5 other host refused', ok: seen.refused === '403', detail: seen.refused },
    ];
  } finally {
    await rm(host, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const home = homedir();
  const jarvisHome = join(home, '.jarvis');
  const config = new FileConfigProvider(join(jarvisHome, 'jarvis.config.json'));
  const limits = config.load().sandbox;
  config.close();
  const hidden = protectedPaths(home, jarvisHome).map((p) => p.path);
  const sandbox = new BwrapSandbox({
    limits: () => limits,
    protectedPaths: protectedPaths(home, jarvisHome),
    logger: new ConsoleLogger({ redact: (line) => line, level: 'error' }),
  });
  const results = await runSandboxCheck(sandbox, hidden);
  for (const r of results) {
    process.stdout.write(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}: ${r.detail}\n`);
  }
  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
