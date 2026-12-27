import { join } from 'node:path';
import { toolsByRole } from '@jarvis/shared';
import type { RunSpec } from '../../application/index.js';
import {
  claudeAiAllowRules,
  claudeAiDenyRules,
  usesClaudeAiConnectors,
} from './claude-ai-connectors.js';
import type { RunContext } from './run-context.js';

/**
 * Tools the dispatcher may use without asking: its own MCP tools, read-only file tools (DSP-03) and
 * the web, which it reads as data.
 */
const DISPATCHER_READ_TOOLS = ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch'];
const DISPATCHER_DENIED_TOOLS = ['Edit', 'Write', 'Bash', 'NotebookEdit'];

/**
 * ADR-0018: a `ui_check` worker stands in a pull request's head, whose files (`CLAUDE.md`
 * included) Claude Code reads as instructions. The worker writes no code and runs no checks, so it
 * needs no shell and no editor — with these denied, the worst an injected instruction can do is
 * skew a report the owner reads anyway, not open a shell. The diff it reads is precomputed into
 * `.jarvis/` by the engine (GitWorktreeManager), and the head's code runs only inside
 * `start_dev_server`. `Write` stays: context.md and result.md are the worker's to write.
 */
const UI_CHECK_DENIED_TOOLS = ['Bash', 'Edit', 'NotebookEdit'];

/**
 * ADR-0021: a `ui_check` task reads the memory and writes none. The use cases refuse these too;
 * hiding them keeps the model from even trying.
 */
const UI_CHECK_HIDDEN_MEMORY_TOOLS = [
  'note_insight',
  'confirm_insight',
  'contradict_insight',
  'remember_owner',
];

/**
 * docs/specs/research-tasks.md: a `research` worker is read-only. No shell (so no `git commit`,
 * `git push`, `gh`, no repository checks and no `sed -i`), no editors, and no `Write` anywhere in
 * its working directory — `Write` stays for `result.md`, which lives in the artifacts directory,
 * outside the worktree. The Jarvis tools that would spec, commit, open a PR or comment on one are
 * hidden too (the engine refuses them by stage as well), and so is the browser.
 */
const RESEARCH_DENIED_TOOLS = ['Bash', 'Edit', 'NotebookEdit', 'mcp__playwright'];
const RESEARCH_HIDDEN_JARVIS_TOOLS = [
  'submit_spec_for_approval',
  'propose_checks',
  'open_pr',
  'pr_status',
  'start_dev_server',
  'stop_dev_server',
  'comment_on_pr',
];

/** ADR-0034: the run statistics are for research tasks; build and ui_check runs do not see them. */
const STATS_TOOLS = ['task_stats', 'period_stats'];

/** `//` is how a permission rule names an absolute path. */
const writeRuleFor = (dir: string): string => `Write(/${dir.replace(/\/+$/, '')}/**)`;

export const mcpToolName = (tool: string): string => `mcp__jarvis__${tool}`;

/** The argv of one `claude` process (ADR-0003, ADR-0009). The prompt itself goes over stdin. */
export function buildRunArgs(
  spec: RunSpec,
  ctx: Pick<
    RunContext,
    | 'agentDir'
    | 'runDir'
    | 'ownerPluginDir'
    | 'ownerPluginPresent'
    | 'vendorPluginDirs'
    | 'claudeAiConnectors'
  >,
): string[] {
  // ADR-0027: the owner's claude.ai connectors exist only for a run that is not strict and reads
  // the `user` settings source. Both are given up only when the owner listed a connector.
  const connectors = usesClaudeAiConnectors(ctx.claudeAiConnectors, spec.taskKind)
    ? ctx.claudeAiConnectors
    : [];
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--input-format',
    'stream-json',
    ...(spec.resumeSessionId ? ['--resume', spec.resumeSessionId] : []),
    '--model',
    spec.model,
    '--max-turns',
    String(spec.maxTurns),
    ...(spec.maxBudgetUsd === undefined ? [] : ['--max-budget-usd', String(spec.maxBudgetUsd)]),
    '--plugin-dir',
    ctx.agentDir,
    // ADR-0025: the owner's own plugin, for every role, after the built-in one.
    ...(ctx.ownerPluginDir !== undefined && ctx.ownerPluginPresent === true
      ? ['--plugin-dir', ctx.ownerPluginDir]
      : []),
    // ADR-0031: plugins the owner installed by hand, for every role, after the owner's own.
    ...(ctx.vendorPluginDirs ?? []).flatMap((dir) => ['--plugin-dir', dir]),
    '--setting-sources',
    // ADR-0018: a `ui_check` run's working directory is a pull request's head, which may be
    // someone else's. `project` and `local` read `.claude/settings.json` from exactly there. They
    // cannot raise permissions — project `allow` rules wait for workspace trust and a task
    // worktree is never trusted — but `deny` and `ask` apply at once, so a hostile head could
    // refuse the browser and turn every check into `inconclusive`. The owner's own user settings
    // stay; only the checked-out tree loses its vote.
    spec.taskKind === 'ui_check'
      ? 'user'
      : connectors.length > 0
        ? 'user,project,local'
        : 'project,local',
    '--mcp-config',
    join(ctx.runDir, 'mcp.json'),
    ...(connectors.length > 0 ? [] : ['--strict-mcp-config']),
    '--permission-prompt-tool',
    mcpToolName('approve'),
    '--settings',
    join(ctx.runDir, 'settings.json'),
    '--append-system-prompt-file',
    join(ctx.runDir, 'system.md'),
  ];
  if (spec.role === 'worker' && spec.taskKind === 'ui_check') {
    args.push(
      '--disallowedTools',
      [
        ...UI_CHECK_DENIED_TOOLS,
        ...[...UI_CHECK_HIDDEN_MEMORY_TOOLS, ...STATS_TOOLS].map(mcpToolName),
      ].join(','),
    );
  }
  if (spec.role === 'worker' && (spec.taskKind ?? 'build') === 'build') {
    args.push('--disallowedTools', STATS_TOOLS.map(mcpToolName).join(','));
  }
  if (spec.role === 'worker' && spec.taskKind === 'research') {
    args.push(
      '--disallowedTools',
      [
        ...RESEARCH_DENIED_TOOLS,
        ...RESEARCH_HIDDEN_JARVIS_TOOLS.map(mcpToolName),
        writeRuleFor(spec.cwd),
      ].join(','),
    );
  }
  if (spec.role === 'dispatcher') {
    args.push(
      '--allowedTools',
      [
        ...toolsByRole.dispatcher.map(mcpToolName),
        ...DISPATCHER_READ_TOOLS,
        ...claudeAiAllowRules(connectors),
      ].join(','),
      '--disallowedTools',
      [...DISPATCHER_DENIED_TOOLS, ...claudeAiDenyRules(connectors)].join(','),
    );
  }
  return args;
}
