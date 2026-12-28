import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TokenUsage } from '@jarvis/shared';
import type {
  ModelFailure,
  ModelProvider,
  ModelRequest,
  ModelResult,
} from '../../application/ports/model-provider.js';
import type { EnvSource } from '../config/index.js';
import { buildChildEnv } from './child-env.js';

/** ADR-0037: the only tools a reviewer has. Nothing that writes, runs or reaches the network. */
export const REVIEWER_TOOLS = ['Read', 'Glob', 'Grep'] as const;
const MAX_TURNS = 60;
/** More than any answer: a CLI that prints this much is broken. */
const MAX_OUTPUT_CHARS = 5_000_000;

const NOT_LOGGED_IN = /not logged in|please run \/login|invalid api key|authentication_error/i;
const QUOTA = /usage limit|limit reached|rate.?limit|hit your .*limit/i;

export interface ClaudeModelProviderOptions {
  readonly binary: string;
  readonly envSource: EnvSource;
  readonly agentDir: string;
  readonly attachmentsDir?: string;
  readonly redact: (text: string) => string;
}

/** The same denies a worker has for secrets and the owner's files, in the reviewer's words. */
export async function reviewerDenies(
  options: Pick<ClaudeModelProviderOptions, 'agentDir' | 'attachmentsDir'>,
): Promise<string[]> {
  const file = await readFile(join(options.agentDir, 'settings', 'worker.json'), 'utf8');
  const { permissions } = JSON.parse(file) as { permissions?: { deny?: string[] } };
  const attachments = options.attachmentsDir?.replace(/\/+$/, '');
  return [
    ...(permissions?.deny ?? []),
    ...(attachments === undefined ? [] : [`Edit(/${attachments}/**)`, `Write(/${attachments}/**)`]),
  ];
}

export function reviewerArgs(request: ModelRequest, deny: readonly string[]): string[] {
  return [
    '-p',
    '--output-format',
    'json',
    '--json-schema',
    JSON.stringify(request.jsonSchema),
    ...(request.model === undefined ? [] : ['--model', request.model]),
    '--max-turns',
    String(MAX_TURNS),
    // No user, project or local settings (so no hooks from the reviewed tree) and file tools
    // confined to the working directory.
    '--restricted',
    '--tools',
    REVIEWER_TOOLS.join(','),
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--settings',
    JSON.stringify({ permissions: { deny } }),
  ];
}

const count = (value: unknown): number => (typeof value === 'number' ? value : 0);

function tokensOf(usage: unknown): TokenUsage | null {
  if (typeof usage !== 'object' || usage === null) return null;
  const u = usage as Record<string, unknown>;
  return {
    input: count(u['input_tokens']),
    output: count(u['output_tokens']),
    cacheRead: count(u['cache_read_input_tokens']),
    cacheWrite: count(u['cache_creation_input_tokens']),
  };
}

/** "… · resets 3pm": the CLI's own words for when the quota comes back. */
const resetOf = (text: string): { resetsAt?: string } => {
  const when = /resets? (?:at )?([^\n·.]{1,40})/i.exec(text)?.[1]?.trim();
  return when === undefined ? {} : { resetsAt: when };
};

const failureOf = (text: string): ModelFailure =>
  NOT_LOGGED_IN.test(text) ? 'not_logged_in' : QUOTA.test(text) ? 'quota' : 'unavailable';

/** What `--output-format json` printed, or what went wrong instead. */
export function readAnswer(stdout: string, stderr: string): ModelResult {
  let line: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (typeof parsed === 'object' && parsed !== null) line = parsed as Record<string, unknown>;
  } catch {
    // Not JSON: judged by what the CLI said below.
  }
  if (line === null) {
    const said = `${stdout}\n${stderr}`.trim();
    return { status: failureOf(said), detail: said.slice(0, 500), tokens: null };
  }
  const tokens = tokensOf(line['usage']);
  const text = typeof line['result'] === 'string' ? line['result'] : String(line['subtype']);
  if (line['is_error'] === true) {
    return { status: failureOf(text), detail: text.slice(0, 500), tokens, ...resetOf(text) };
  }
  if (line['structured_output'] === undefined) {
    return { status: 'malformed', detail: 'the answer carries no structured output', tokens };
  }
  return { status: 'ok', output: line['structured_output'], tokens };
}

/** ADR-0037: a one-shot, read-only `claude -p` on the owner's subscription login. */
export class ClaudeModelProvider implements ModelProvider {
  constructor(private readonly options: ClaudeModelProviderOptions) {}

  async run(request: ModelRequest): Promise<ModelResult> {
    const { binary, envSource, redact } = this.options;
    const args = reviewerArgs(request, await reviewerDenies(this.options));
    const result = await new Promise<ModelResult>((resolve) => {
      const child = spawn(binary, args, {
        cwd: request.cwd,
        // A reviewer gets what a worker gets: the login, no API keys, no git or GitHub credential.
        env: buildChildEnv(envSource, { role: 'worker' }),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const kill = () => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, request.timeoutMs);
      request.signal?.addEventListener('abort', kill, { once: true });
      if (request.signal?.aborted) kill();
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stdout.length > MAX_OUTPUT_CHARS) kill();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-2000);
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        resolve({ status: 'unavailable', detail: error.message, tokens: null });
      });
      child.on('close', () => {
        clearTimeout(timer);
        resolve(
          timedOut
            ? { status: 'timeout', detail: `no answer in ${request.timeoutMs} ms`, tokens: null }
            : readAnswer(stdout, stderr),
        );
      });
      // A process that exits before reading its input must not crash the engine.
      child.stdin.on('error', () => {});
      child.stdin.end(request.prompt);
    });
    return result.status === 'ok' ? result : { ...result, detail: redact(result.detail) };
  }
}
