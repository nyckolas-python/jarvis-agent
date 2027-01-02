import { constants } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  CheckResult,
  CheckRunner,
  CheckRunOutcome,
  CheckRunSpec,
} from '../../application/ports/check-runner.js';
import type { ProcessSandbox } from '../../application/ports/process-sandbox.js';
import { gitMounts } from '../codex/codex-executor-sandbox.js';

const TAIL_LINES = 60;
const TAIL_CHARS = 4000;

/**
 * T-10 D2: checks of a task written by a sandboxed executor run that code, so they run in the same
 * kind of sandbox. Everything else goes to the host runner.
 */
export class SandboxCheckRunner implements CheckRunner {
  constructor(
    private readonly options: {
      readonly host: CheckRunner;
      readonly sandbox: ProcessSandbox;
      readonly path: string | undefined;
      readonly allowHosts: readonly string[];
    },
  ) {}

  async run(spec: CheckRunSpec): Promise<CheckRunOutcome> {
    if (spec.sandboxed !== true) return this.options.host.run(spec);
    const results: CheckResult[] = [];
    await mkdir(dirname(spec.logPath), { recursive: true });
    for (const command of spec.commands) {
      if (spec.signal.aborted) break;
      const started = Date.now();
      // No git data (the clean base checkout) means no comparison: a check that calls git would fail
      // there and be excused as red on the base too.
      let git: Awaited<ReturnType<typeof gitMounts>>;
      try {
        git = await gitMounts(spec.cwd);
      } catch (error) {
        return { results, unavailable: { command, detail: (error as Error).message } };
      }
      const launch = await this.options.sandbox.start({
        command: 'sh',
        args: ['-c', command],
        cwd: spec.cwd,
        env: { CI: 'true', HOME: '/tmp', PATH: this.options.path ?? '/usr/bin:/bin' },
        mounts: [{ source: spec.cwd, writable: true }, ...git],
        allowHosts: this.options.allowHosts,
        timeoutMs: spec.timeoutMs,
        signal: spec.signal,
      });
      // Never on the host instead: that is the thing this runner exists to prevent.
      if (launch.status === 'unavailable') {
        return { results, unavailable: { command, detail: launch.reason } };
      }
      const child = launch.process;
      let tail = '';
      const take = (chunk: Buffer | string) => {
        tail = (tail + String(chunk)).slice(-TAIL_CHARS * 2);
      };
      child.stdout.on('data', take);
      child.stderr.on('data', take);
      child.stdin.end();
      const progress = setInterval(() => {
        spec.onProgress(
          `checks running: ${command} (${Math.round((Date.now() - started) / 1000)}s)`,
        );
      }, 30_000);
      const exit = await child.done.finally(() => clearInterval(progress));
      const shown = tail.trimEnd().split('\n').slice(-TAIL_LINES).join('\n').slice(-TAIL_CHARS);
      // Never through a link: the log sits beside files the sandboxed executor can write.
      await writeFile(spec.logPath, `$ ${command}\n${shown}\n[exit ${String(exit.code)}]\n`, {
        flag: constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
      });
      if (exit.code === 127) return { results, unavailable: { command, detail: shown } };
      results.push({
        command,
        exitCode: exit.reason === 'exited' ? exit.code : null,
        timedOut: exit.reason === 'timeout',
        durationMs: Date.now() - started,
        tail: shown,
      });
    }
    return { results, unavailable: null };
  }
}
