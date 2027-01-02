import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Logger } from '../../application/ports/logger.js';
import type {
  ProcessSandbox,
  SandboxAvailability,
  SandboxExit,
  SandboxLaunch,
  SandboxRequest,
} from '../../application/ports/process-sandbox.js';
import {
  assertAllowedMounts,
  assertNoSecrets,
  bwrapArgs,
  scopeArgs,
  type ProtectedPath,
  type SandboxLimits,
} from './bwrap-args.js';
import { startEgressProxy, type EgressProxy } from './egress-proxy.js';

const FORWARDER = fileURLToPath(new URL('./forwarder.mjs', import.meta.url));
const run = promisify(execFile);
const MAX_REFUSED = 50;

/** A protected path that is itself a symlink is guarded under both names. */
async function withRealPaths(paths: readonly ProtectedPath[]): Promise<ProtectedPath[]> {
  const real = (path: string) => realpath(path).catch(() => path);
  const resolved = await Promise.all(
    paths.map(async ({ path, except = [] }) => ({
      path: await real(path),
      except: [...except, ...(await Promise.all(except.map(real)))],
    })),
  );
  return [...paths, ...resolved].map(({ path, except = [] }) => ({
    path,
    except: [...except, ...resolved.flatMap((r) => r.except)],
  }));
}

/** What the engine must never hand to a foreign process. */
export function protectedPaths(home: string, jarvisHome: string): ProtectedPath[] {
  return [
    {
      path: jarvisHome,
      // The work itself: task artifacts, worktrees, their clones and the session files of codex and agy.
      except: ['tasks', 'worktrees', 'repos', 'codex-sessions', 'agy-sessions'].map((dir) =>
        join(jarvisHome, dir),
      ),
    },
    { path: join(home, '.ssh') },
    { path: join(home, '.config', 'gh') },
    { path: join(home, '.config', 'git') },
    { path: join(home, '.gitconfig') },
    { path: join(home, '.git-credentials') },
    { path: join(home, '.netrc') },
    { path: join(home, '.claude') },
    { path: '/etc/jarvis' },
  ];
}

export interface BwrapSandboxOptions {
  readonly limits: () => SandboxLimits;
  readonly protectedPaths: readonly ProtectedPath[];
  readonly logger: Logger;
  readonly platform?: NodeJS.Platform;
}

/**
 * The environment of `systemd-run` and of `bwrap` itself. `--clearenv` covers only the command:
 * bwrap's own variables stay readable in `/proc/1/environ`, so the engine's never reach it.
 */
const hostEnv = (): Record<string, string> => ({
  PATH: '/usr/local/bin:/usr/bin:/bin',
  XDG_RUNTIME_DIR: `/run/user/${userInfo().uid}`,
});

const LIMITS_PROBE =
  'cg=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup); cat $cg/memory.max $cg/pids.max $cg/cpu.max';

export class BwrapSandbox implements ProcessSandbox {
  constructor(private readonly options: BwrapSandboxOptions) {}

  async availability(): Promise<SandboxAvailability> {
    const platform = this.options.platform ?? process.platform;
    if (platform !== 'linux') return { available: false, reason: `needs Linux, not ${platform}` };
    const limits = this.options.limits();
    const inScope = (command: string[]) =>
      run('systemd-run', [...scopeArgs(limits), ...command], { env: hostEnv(), timeout: 15_000 });
    try {
      const { stdout } = await inScope(['sh', '-c', LIMITS_PROBE]);
      // systemd accepts a limit whose cgroup controller is not delegated and then ignores it.
      if (stdout.trim().split('\n').length !== 3 || /^max\b/m.test(stdout)) {
        return { available: false, reason: 'the user scope does not apply the resource limits' };
      }
      await inScope(['bwrap', '--unshare-all', '--ro-bind', '/', '/', '--', 'true']);
      return { available: true };
    } catch (error) {
      const said = (error as { stderr?: string }).stderr?.trim();
      return {
        available: false,
        reason: (said || (error as Error).message).slice(0, 500),
      };
    }
  }

  async start(request: SandboxRequest): Promise<SandboxLaunch> {
    assertNoSecrets(request.env);
    const mounts = await Promise.all(
      request.mounts.map(async (m) => ({
        ...m,
        source: await realpath(m.source),
        target: m.target ?? m.source,
      })),
    );
    assertAllowedMounts(
      mounts.map((m) => m.source),
      await withRealPaths(this.options.protectedPaths),
    );
    const availability = await this.availability();
    if (!availability.available) return { status: 'unavailable', reason: availability.reason };

    // mkdtemp gives 0700, and a short path: a Unix socket name is limited to about 100 bytes.
    const netDir = await mkdtemp(join(tmpdir(), 'sbx-'));
    const refused = new Set<string>();
    let proxy: EgressProxy | undefined;
    const cleanUp = async () => {
      await proxy?.close();
      await rm(netDir, { recursive: true, force: true });
    };
    let child: ChildProcessWithoutNullStreams;
    try {
      proxy = await startEgressProxy({
        socketPath: join(netDir, 'proxy.sock'),
        allowHosts: request.allowHosts,
        // The sandboxed process chooses the targets: each is kept and logged once, up to a cap.
        onRefused: (target, reason) => {
          const short = target.slice(0, 200);
          if (refused.has(short) || refused.size >= MAX_REFUSED) return;
          refused.add(short);
          this.options.logger.warn('sandbox proxy refused a connection', { target: short, reason });
        },
      });
      const args = bwrapArgs(request, mounts, {
        nodeBinary: process.execPath,
        forwarder: FORWARDER,
        netDir,
      });
      child = spawn('systemd-run', [...scopeArgs(this.options.limits()), 'bwrap', ...args], {
        env: hostEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (error) {
      await cleanUp();
      return { status: 'unavailable', reason: (error as Error).message.slice(0, 500) };
    }

    let reason: SandboxExit['reason'] = 'exited';
    const kill = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    };
    const stop = (why: SandboxExit['reason']) => {
      reason = why;
      kill();
    };
    const timer = setTimeout(() => stop('timeout'), request.timeoutMs);
    const abort = () => stop('aborted');
    request.signal?.addEventListener('abort', abort, { once: true });
    if (request.signal?.aborted) abort();
    // A process that exits before reading its input must not crash the engine.
    child.stdin.on('error', () => {});

    const done = new Promise<SandboxExit>((resolve) => {
      let finished = false;
      const finish = (code: number | null, signal: string | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        request.signal?.removeEventListener('abort', abort);
        void cleanUp().finally(() => resolve({ code, signal, reason, refused: [...refused] }));
      };
      child.on('error', (error) => {
        this.options.logger.error('sandbox process failed', { error: error.message });
        finish(null, null);
      });
      child.on('close', finish);
    });

    return {
      status: 'ok',
      process: {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        done,
        kill: () => stop('aborted'),
      },
    };
  }
}
