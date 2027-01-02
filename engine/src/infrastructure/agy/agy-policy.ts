import { readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { deniedCommand, judgeChange } from '../codex/codex-policy.js';
import { TOKEN_FILE } from './agy-sandbox.js';

/** Folders agy reads commands, hooks and MCP servers from. */
export const CUSTOMIZATION_DIRS = ['.agents', '.agent', '_agents', '.gemini'];
export const TOOL_SERVER = 'jarvis';

export interface PolicyContext {
  readonly cwd: string;
  readonly artifactsDir?: string;
  readonly readOnlyWorktree: boolean;
  /** Folders beside the worktree and artifacts that may be read. */
  readonly readDirs: readonly string[];
  readonly baseBranches: readonly string[];
  /** The engine tools of this run. */
  readonly tools: readonly string[];
}

export interface Judged {
  readonly verdict: 'accept' | 'decline' | 'ask';
  /** How the call is shown, on a card and in the journal. */
  readonly tool: string;
  readonly input: Record<string, unknown>;
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

const inside = (dir: string, path: string) => path === dir || path.startsWith(dir + sep);

/** Every path a call names: its locations and the path-like arguments. */
function pathsOf(call: Record<string, unknown>, args: Record<string, unknown>): string[] {
  const locations = Array.isArray(call['locations']) ? call['locations'] : [];
  return [
    ...locations.map((location) => record(location)['path']),
    ...Object.entries(args)
      .filter(([name]) => /path|file$|dir|folder|cwd/i.test(name))
      .flatMap(([, value]) => value),
  ].filter((path): path is string => typeof path === 'string' && path !== '');
}

/** What a tool call is called in the journal and on cards. */
export function describeCall(toolCall: unknown): Pick<Judged, 'tool' | 'input'> {
  const call = record(toolCall);
  const args = record(call['rawInput'] ?? call['args']);
  const name = String(call['name'] ?? call['kind'] ?? 'tool');
  if (name === 'run_command') return { tool: 'Bash', input: { command: args['CommandLine'] } };
  if (name === 'call_mcp_tool') {
    const server = String(args['ServerName']);
    return {
      tool: `mcp__${server}__${String(args['ToolName'])}`,
      input: record(args['Arguments']),
    };
  }
  const paths = [...new Set(pathsOf(call, args))].join(', ');
  if (call['kind'] === 'edit') return { tool: 'Edit', input: { file_path: paths } };
  if (call['kind'] === 'read') return { tool: 'Read', input: { file_path: paths } };
  return { tool: name, input: args };
}

/** Where `path` leads on the host, through links, whether or not it exists yet. */
function actual(path: string, hops = 0): string {
  try {
    return realpathSync(path);
  } catch {
    // Missing, or a link to something missing: follow it by hand.
  }
  const parent = dirname(path);
  if (parent === path) return path;
  const at = join(actual(parent, hops), basename(path));
  try {
    const target = resolve(dirname(at), readlinkSync(at));
    // A loop of links leads nowhere that may be accepted.
    return hops > 20 ? sep : actual(target, hops + 1);
  } catch {
    return at;
  }
}

/** ADR-0039: deny rules first, then what needs no card; the rest is the owner's call. */
export function judgeToolCall(toolCall: unknown, context: PolicyContext): Judged {
  const call = record(toolCall);
  const args = record(call['rawInput'] ?? call['args']);
  const shown = describeCall(call);
  const judged = (verdict: Judged['verdict']): Judged => ({ verdict, ...shown });
  const { name, kind } = call;
  if (typeof call['toolCallId'] !== 'string' || typeof name !== 'string') return judged('decline');

  if (name === 'run_command' || kind === 'execute') {
    if (name === 'call_mcp_tool') {
      if (args['ServerName'] !== TOOL_SERVER) return judged('ask');
      return judged(context.tools.includes(String(args['ToolName'])) ? 'accept' : 'decline');
    }
    const command = args['CommandLine'];
    if (
      typeof command !== 'string' ||
      command.includes(TOKEN_FILE) ||
      deniedCommand(command, context.baseBranches)
    ) {
      return judged('decline');
    }
    return judged('ask');
  }

  const named = pathsOf(call, args).map((path) => resolve(context.cwd, path));
  // A committed link must not lead out: every path is judged by where it really goes.
  const paths = named.map((path) => actual(path));
  if ([...named, ...paths].some((path) => path.includes(TOKEN_FILE))) return judged('decline');
  const cwd = actual(context.cwd);
  const own = [cwd, ...(context.artifactsDir === undefined ? [] : [actual(context.artifactsDir)])];
  if (kind === 'read' || kind === 'search') {
    const readable = [...own, ...context.readDirs.map((dir) => actual(dir))];
    const all = paths.length > 0 && paths.every((p) => readable.some((dir) => inside(dir, p)));
    return judged(all ? 'accept' : 'ask');
  }
  if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    const custom = [...named, ...paths].some((path) =>
      (inside(context.cwd, path)
        ? path.slice(context.cwd.length)
        : inside(cwd, path)
          ? path.slice(cwd.length)
          : path
      )
        .split(sep)
        .some((part) => CUSTOMIZATION_DIRS.includes(part)),
    );
    if (custom) return judged('decline');
    const writable = context.readOnlyWorktree ? own.slice(1) : own;
    return judged(judgeChange(paths, cwd, writable));
  }
  return judged('ask');
}
