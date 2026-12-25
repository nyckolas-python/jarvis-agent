import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { toolsByRole, type Role } from '@jarvis/shared';
import type { RunSpec } from '../../application/index.js';
import {
  claudeAiAllowRules,
  claudeAiDenyRules,
  usesClaudeAiConnectors,
} from './claude-ai-connectors.js';
import type { RunContext } from './run-context.js';

type Json = Record<string, unknown>;

/** Dispatcher runs plan and talk, they never change files (DSP-03). The web is read without asking. */
export function buildDispatcherSettings(ctx: Pick<RunContext, 'claudeAiConnectors'>): Json {
  const connectors = ctx.claudeAiConnectors ?? [];
  return {
    permissions: {
      allow: [
        'Read',
        'Glob',
        'Grep',
        'WebFetch',
        'WebSearch',
        ...ownToolRules('dispatcher'),
        ...claudeAiAllowRules(connectors),
      ],
      deny: ['Edit', 'Write', 'Bash', 'NotebookEdit', ...claudeAiDenyRules(connectors)],
    },
  };
}

/** A role's own Jarvis tools never need owner approval; `approve` is the approval path itself. */
function ownToolRules(role: Role): string[] {
  return toolsByRole[role]
    .filter((tool) => tool !== 'approve')
    .map((tool) => `mcp__jarvis__${tool}`);
}

const unique = (items: readonly string[]): string[] => [...new Set(items)];

/** ADR-0014: pinned, because `@latest` in an agent runtime makes a run non-reproducible. */
export const PLAYWRIGHT_MCP = '@playwright/mcp@0.0.84';

/**
 * The Playwright release `PLAYWRIGHT_MCP` depends on. A browser build belongs to one revision, so
 * the runtime image must install chromium from this exact release or the MCP server cannot launch
 * the browser it finds. `docker/runtime/Dockerfile` installs it; a test holds the two together.
 */
export const PLAYWRIGHT_BROWSER_VERSION = '1.65.0-alpha-2026-10-30';

/** The chromium build that release launches; `uiBrowserMissing` looks for its folder. */
export const PLAYWRIGHT_CHROMIUM_REVISION = '1252';

/**
 * ADR-0014: what the `ui-tester` subagent may do in the browser. Everything that drives the UI
 * the way a person would, plus what it needs to read console and network.
 */
export const BROWSER_TOOLS = [
  'browser_navigate',
  'browser_navigate_back',
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_press_key',
  'browser_hover',
  'browser_select_option',
  'browser_drag',
  'browser_drop',
  'browser_find',
  'browser_wait_for',
  'browser_resize',
  'browser_console_messages',
  'browser_network_requests',
  'browser_network_request',
  'browser_handle_dialog',
  'browser_tabs',
  'browser_close',
  'browser_emulate_media',
  // Picking a file is something a person does in a form. Denying it did not make the check safer,
  // it made it shallower: a cover image, an avatar or an import is simply unreachable, and the
  // worker ends up recreating the record through the API, which proves nothing about the form
  // (T-6 on quick-blog PR #38, 2026-11-09).
  'browser_file_upload',
] as const;

/**
 * Arbitrary page JavaScript, and only that. Both of these let the agent reach past the interface
 * and satisfy a scenario without the interface working — calling a click handler directly proves
 * nothing about the button. Everything a person can do with a mouse and a keyboard, including
 * choosing a file, stays allowed: the line is "did the user interface do it", not "is the tool
 * powerful".
 */
export const BROWSER_DENIED_TOOLS = ['browser_evaluate', 'browser_run_code_unsafe'] as const;

export const playwrightToolName = (tool: string): string => `mcp__playwright__${tool}`;

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost'] as const;

/**
 * Firebase's Google sign-in loads its popup script from here even against the Auth emulator; blocked, an
 * app that signs in with Google can never be checked. The only outside origin the browser may load (ADR-0028).
 */
const GOOGLE_SIGN_IN_ORIGIN = 'https://apis.google.com';

/**
 * The web UI (`vite preview`, web/vite.config.ts, compose.yaml) proxies the whole owner `/api`,
 * which has no login: a browser that can open it can approve its own permission cards. It is not
 * in the engine's config, so it is named here, next to the block list that needs it.
 */
export const WEB_UI_PORT = 5180;

/** The Playwright MCP server for one worker run: headless, profile-less, pinned to the dev server. */
export function playwrightServer(
  ctx: Pick<RunContext, 'config' | 'apiUrl' | 'protectedPorts'>,
  screenshotsDir: string,
): Json {
  const { ui } = ctx.config;
  const enginePort = new URL(ctx.apiUrl).port;
  // ADR-0026: the ports of the app are chosen by the plan, after this server has started, so the
  // allow-list is "this machine, any port" — and the engine's own API is taken back out of it.
  // Playwright MCP takes **semicolon**-separated lists and evaluates the block-list first.
  const origins = [...LOOPBACK_HOSTS.map((host) => `http://${host}:*`), GOOGLE_SIGN_IN_ORIGIN].join(
    ';',
  );
  // The engine API, the web UI that proxies it, and Postgres: Jarvis's own services, never the app under test.
  const protectedPorts = [
    ...new Set([enginePort, String(WEB_UI_PORT), ...(ctx.protectedPorts ?? []).map(String)]),
  ];
  const blocked = protectedPorts
    .flatMap((port) => LOOPBACK_HOSTS.map((host) => `http://${host}:${port}`))
    .join(';');
  return {
    command: 'npx',
    args: [
      '-y',
      PLAYWRIGHT_MCP,
      '--headless',
      '--isolated',
      '--browser',
      'chromium',
      '--viewport-size',
      '1280x800',
      '--output-dir',
      screenshotsDir,
      // A brake, not a boundary: Playwright MCP says so itself, and it does not cover redirects.
      '--allowed-origins',
      origins,
      '--blocked-origins',
      blocked,
      '--console-level',
      'error',
      '--idle-timeout',
      '300000',
      '--timeout-action',
      '5000',
      '--timeout-navigation',
      '15000',
      '--image-responses',
      'allow',
      // A page must not be able to register tools for the agent (SOUL principle 4).
      '--no-webmcp',
      '--save-session',
      ...(ui.noSandbox ? ['--no-sandbox'] : []),
    ],
  };
}

async function readJson(path: string): Promise<Json> {
  return JSON.parse(await readFile(path, 'utf8')) as Json;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** Denies the engine adds on top of `agent/settings/worker.json` (SEC-01, SEC-02). */
function baseBranchDenies(remote: string, baseBranch: string): string[] {
  return [
    `Bash(git push ${remote} ${baseBranch}:*)`,
    `Bash(git push -u ${remote} ${baseBranch}:*)`,
    `Bash(git push ${remote} HEAD:${baseBranch}:*)`,
    `Bash(git push ${remote} HEAD:refs/heads/${baseBranch}:*)`,
    `Bash(git push ${remote} *:${baseBranch}:*)`,
    // Delete by refspec: `git push <remote> :<branch>`.
    `Bash(git push ${remote} :*)`,
    `Bash(git push ${remote} +*)`,
    'Bash(gh pr merge:*)',
  ];
}

/**
 * ADR-0025: a worker reads untrusted text all day, so it may not rewrite the instructions the next
 * run starts with. `//` is how a permission rule names an absolute path.
 */
function ownerPluginDenies(ctx: RunContext): string[] {
  if (ctx.ownerPluginDir === undefined) return [];
  const path = `/${ctx.ownerPluginDir.replace(/\/+$/, '')}/**`;
  return [`Edit(${path})`, `Write(${path})`];
}

/** ADR-0031: the same rule for third-party plugins: a worker may not rewrite their hooks or prompts. */
function vendorPluginDenies(ctx: RunContext): string[] {
  if (ctx.vendorPluginsDir === undefined) return [];
  const path = `/${ctx.vendorPluginsDir.replace(/\/+$/, '')}/**`;
  return [`Edit(${path})`, `Write(${path})`];
}

/** ATT-19: the owner's files are input; a run cannot rewrite or replace them. */
function attachmentDenies(ctx: RunContext): string[] {
  if (ctx.attachmentsDir === undefined) return [];
  const path = `/${ctx.attachmentsDir.replace(/\/+$/, '')}/**`;
  return [`Edit(${path})`, `Write(${path})`];
}

export async function buildWorkerSettings(
  ctx: RunContext,
  taskKind?: RunSpec['taskKind'],
  taskBase?: string,
): Promise<Json> {
  // ADR-0027: read tools of the listed claude.ai connectors, and a deny for the rest of them.
  const connectors = usesClaudeAiConnectors(ctx.claudeAiConnectors, taskKind)
    ? ctx.claudeAiConnectors
    : [];
  const base = await readJson(join(ctx.agentDir, 'settings', 'worker.json'));
  const permissions = (base['permissions'] ?? {}) as Json;
  const { remote, baseBranch } = ctx.config.repo;
  const browserAllow = ctx.config.ui.enabled ? BROWSER_TOOLS.map(playwrightToolName) : [];
  return {
    ...base,
    permissions: {
      ...permissions,
      allow: unique([
        ...stringList(permissions['allow']),
        ...ctx.config.allowlist.autoAllowedCommands,
        ...ownToolRules('worker'),
        ...browserAllow,
        ...claudeAiAllowRules(connectors),
      ]),
      deny: unique([
        ...stringList(permissions['deny']),
        ...baseBranchDenies(remote, baseBranch),
        // A clone made on demand calls its remote `origin`, whatever `repo.remote` is.
        ...(taskBase === undefined
          ? []
          : [...baseBranchDenies(remote, taskBase), ...baseBranchDenies('origin', taskBase)]),
        ...BROWSER_DENIED_TOOLS.map(playwrightToolName),
        ...ownerPluginDenies(ctx),
        ...vendorPluginDenies(ctx),
        ...attachmentDenies(ctx),
        ...claudeAiDenyRules(connectors),
      ]),
    },
  };
}

/**
 * `agent/SOUL.md` followed by the role prompt: the CLI takes a single system prompt file. A `ui_check` or
 * `research` worker also gets its own section (`worker.<kind>.md`); a build worker never reads those two.
 */
export async function buildSystemPrompt(
  ctx: RunContext,
  role: RunSpec['role'],
  taskKind?: RunSpec['taskKind'],
): Promise<string> {
  const read = (name: string) => readFile(join(ctx.agentDir, name), 'utf8');
  const parts = [await read('SOUL.md'), await read(`prompts/${role}.md`)];
  if (role === 'worker' && (taskKind === 'ui_check' || taskKind === 'research')) {
    parts.push(await read(`prompts/worker.${taskKind}.md`));
  }
  return `${parts.map((part) => part.trimEnd()).join('\n\n')}\n`;
}

function substitute(value: unknown, secrets: RunContext['connectorSecrets']): unknown {
  if (typeof value === 'string') {
    return value.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
      (_, name: string) => secrets[name] ?? '',
    );
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, secrets));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [key, substitute(v, secrets)]),
    );
  }
  return value;
}

/** The connector servers exactly as written in `servers.json`: `${VAR}` placeholders untouched. */
export async function readRawConnectors(
  ctx: Pick<RunContext, 'connectorsFile'>,
): Promise<Record<string, Json>> {
  if (!ctx.connectorsFile) return {};
  let raw: Json;
  try {
    raw = await readJson(ctx.connectorsFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  return (raw['mcpServers'] ?? {}) as Record<string, Json>;
}

async function readConnectors(ctx: RunContext): Promise<Json> {
  return substitute(await readRawConnectors(ctx), ctx.connectorSecrets) as Json;
}

/** The engine's own MCP server (ADR-0004): how to start it and what it is told about the run. */
export function jarvisServer(
  ctx: Pick<RunContext, 'mcpServer' | 'apiUrl'>,
  role: RunSpec['role'],
  runToken: string,
): Json {
  return {
    command: ctx.mcpServer.command,
    args: [...ctx.mcpServer.args],
    env: {
      JARVIS_API_URL: ctx.apiUrl,
      JARVIS_RUN_TOKEN: runToken,
      JARVIS_ROLE: role,
    },
  };
}

/** ADR-0014: the browser is a worker tool, and only when the owner turned the UI check on. */
export function playwrightEnabled(
  role: RunSpec['role'],
  ctx: Pick<RunContext, 'config'>,
  screenshotsDir: string | undefined,
): boolean {
  return role === 'worker' && ctx.config.ui.enabled && screenshotsDir !== undefined;
}

export async function buildMcpConfig(spec: RunSpec, ctx: RunContext): Promise<Json> {
  const connectors = spec.role === 'worker' ? await readConnectors(ctx) : {};
  const playwright = playwrightEnabled(spec.role, ctx, spec.screenshotsDir)
    ? { playwright: playwrightServer(ctx, spec.screenshotsDir as string) }
    : {};
  return {
    mcpServers: {
      ...connectors,
      ...playwright,
      jarvis: jarvisServer(ctx, spec.role, spec.runToken),
    },
  };
}

/** Writes `system.md`, `mcp.json` and `settings.json` into the (existing) run directory. */
export async function writeRunFiles(runDir: string, spec: RunSpec, ctx: RunContext): Promise<void> {
  const settings =
    spec.role === 'worker'
      ? await buildWorkerSettings(ctx, spec.taskKind, spec.baseBranch)
      : buildDispatcherSettings(ctx);
  const [system, mcp] = await Promise.all([
    buildSystemPrompt(ctx, spec.role, spec.taskKind),
    buildMcpConfig(spec, ctx),
  ]);
  const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
  // mcp.json holds the run token: owner-only.
  await Promise.all([
    writeFile(join(runDir, 'system.md'), system),
    writeFile(join(runDir, 'settings.json'), json(settings)),
    writeFile(join(runDir, 'mcp.json'), json(mcp), { mode: 0o600 }),
  ]);
}
