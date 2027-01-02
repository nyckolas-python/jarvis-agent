import type { ProcessSandbox } from '../../application/ports/process-sandbox.js';

const VERSION_TIMEOUT_MS = 5000;
/** What the forwarder exits with when the command is not there. */
const CANNOT_START = 127;

export type VersionReply =
  | { readonly status: 'ok'; readonly version: string }
  | { readonly status: 'missing' }
  | { readonly status: 'failed' };

/**
 * `<command> --version` of a foreign CLI, which never runs on the host (ADR-0039). The sandbox gets
 * no login file and no host to reach, so nothing can be spent or renewed.
 */
export async function sandboxedVersion(
  sandbox: ProcessSandbox,
  command: string,
  env: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<VersionReply> {
  try {
    const launch = await sandbox.start({
      command,
      args: ['--version'],
      cwd: '/tmp',
      env,
      mounts: [],
      allowHosts: [],
      timeoutMs: VERSION_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    });
    if (launch.status !== 'ok') return { status: 'failed' };
    const { process: child } = launch;
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout = (stdout + chunk).slice(-200)));
    child.stderr.on('data', () => {});
    child.stdin.end();
    const exit = await child.done;
    if (exit.code === CANNOT_START) return { status: 'missing' };
    const version = stdout.trim().split('\n').at(-1);
    return exit.reason === 'exited' && exit.code === 0 && version
      ? { status: 'ok', version }
      : { status: 'failed' };
  } catch {
    return { status: 'failed' };
  }
}
