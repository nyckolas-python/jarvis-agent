import { readFile, rm } from 'node:fs/promises';
import {
  mergeSubscriptionLimits,
  quotaGroup,
  repoSlug,
  type SubscriptionLimits,
} from './domain/index.js';
import { LimitsPoller } from './application/queries/provider-limits.js';
import {
  CodexAccount,
  readLimits as readCodexLimits,
} from './infrastructure/codex/codex-account.js';
import {
  AgyAccount,
  isLoginError as isAgyLoginError,
  readAllLimits,
} from './infrastructure/agy/agy-account.js';
import { hasLogin as hasAgyLogin } from './infrastructure/agy/agy-sandbox.js';
import type { ModelProviders } from './application/ports/model-provider.js';
import { ClaudeModelProvider } from './infrastructure/claude/claude-model-provider.js';
import { agyAvailability } from './infrastructure/agy/agy-executor-sandbox.js';
import { watchAgyLogin } from './infrastructure/agy/agy-login-watch.js';
import { AgyModelProvider } from './infrastructure/agy/agy-model-provider.js';
import { AgyRunner } from './infrastructure/agy/agy-runner.js';
import { defaultLogin } from './infrastructure/agy/agy-sandbox.js';
import { CodexModelProvider } from './infrastructure/codex/codex-model-provider.js';
import { baseBranchOf } from '@jarvis/shared';
import { BitbucketCodeHost } from './infrastructure/bitbucket/bitbucket-code-host.js';
import { secretsOf, type BitbucketCredentials } from './infrastructure/bitbucket/credentials.js';
import { RoutingCodeHost } from './infrastructure/bitbucket/routing-code-host.js';
// Composition root (ADR-0002): the only place adapters are constructed and wired to the application.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { JarvisConfig } from '@jarvis/shared';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import {
  createApplication,
  type Application,
  type BranchPublisher,
  type CodeHost,
  type ConfigStatus,
} from './application/index.js';
import type { AgentRunner } from './application/ports/agent-runner.js';
import type { ExecutorStates } from './application/queries/get-providers.js';
import { SandboxCheckRunner } from './infrastructure/checks/sandbox-check-runner.js';
import { CodexRunner } from './infrastructure/codex/codex-runner.js';
import { defaultAuthFile, hasLogin } from './infrastructure/codex/codex-sandbox.js';
import type { ToolServer } from './infrastructure/codex/tool-bridge.js';
import { buildSystemPrompt, jarvisServer } from './infrastructure/claude/run-files.js';
import type { RunContext } from './infrastructure/claude/run-context.js';
import { ShellCheckRunner } from './infrastructure/checks/shell-check-runner.js';
import { GitBranchPublisher } from './infrastructure/git/git-branch-publisher.js';
import { FileArtifactStore } from './infrastructure/artifacts/file-artifact-store.js';
import { FileAttachmentStore } from './infrastructure/attachments/file-attachment-store.js';
import {
  DockerDevServer,
  uiBrowserMissing,
} from './infrastructure/dev-server/docker-dev-server.js';
import { HttpHeartbeat } from './infrastructure/heartbeat/http-heartbeat.js';
import { NtfyNotifier } from './infrastructure/notifications/ntfy-notifier.js';
import { buildChildEnv } from './infrastructure/claude/child-env.js';
import { claudePlanSource } from './infrastructure/claude/claude-plan-source.js';
import { ClaudeCliRunner } from './infrastructure/claude/index.js';
import { listMcpServers } from './infrastructure/claude/mcp-listing.js';
import { FileCapabilityCatalog } from './infrastructure/capabilities/file-capability-catalog.js';
import { FileOwnerPluginStore } from './infrastructure/capabilities/file-owner-plugin-store.js';
import type { RunSpec } from './application/index.js';
import { SystemClock } from './infrastructure/clock/system-clock.js';
import {
  createRedactor,
  ensureHome,
  FileConfigProvider,
  jarvisHome,
  loadEnv,
  readEngineVersion,
  vendorPluginDirs,
  StartupError,
  type EnvSource,
  type JarvisEnv,
} from './infrastructure/config/index.js';
import { createConnectionChecks, execFileWith } from './infrastructure/connections/index.js';
import {
  createDatabase,
  createPool,
  migrate,
  PgDatabasePing,
  PgUnitOfWork,
} from './infrastructure/db/index.js';
import { runGit } from './infrastructure/git/run-git.js';
import { GitWorktreeManager } from './infrastructure/git/git-worktree-manager.js';
import {
  AllowedRepoResolver,
  remoteRepoRef,
  sameRepo,
} from './infrastructure/git/allowed-repo-resolver.js';
import type { RepoResolver } from './application/index.js';
import { CodeHostError, GitHubCodeHost, defaultGitHubRepo } from './infrastructure/github/index.js';
import { CryptoIdGenerator } from './infrastructure/ids/crypto-id-generator.js';
import { ConsoleLogger } from './infrastructure/logging/console-logger.js';
import { BwrapSandbox, protectedPaths } from './infrastructure/sandbox/bwrap-sandbox.js';
import { FileProfileFiles } from './infrastructure/profile/file-profile-files.js';
import { FileProfileStore } from './infrastructure/profile/file-profile-store.js';
import { AgentsMdRepoInfo } from './infrastructure/repo/agents-md-repo-info.js';
import { SseHub } from './infrastructure/sse/sse-hub.js';
import { WebOwnerChannel } from './infrastructure/sse/web-owner-channel.js';
import { LOOPBACK_HOST, buildServer } from './presentation/http/server.js';
import type { TimerDeps } from './presentation/timers/index.js';

/** `<repo checkout>/agent`: the Claude Code plugin the runs load (ADR-0009). */
const AGENT_DIR = fileURLToPath(new URL('../../agent', import.meta.url));
/** The checkout the engine runs from: its `origin` is Jarvis's own repository (ADR-0012). */
const JARVIS_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx');
const MCP_ENTRY = fileURLToPath(new URL('./presentation/mcp/main.ts', import.meta.url));

const MCP_SERVER = {
  command: process.execPath,
  args: ['--import', TSX_LOADER, MCP_ENTRY],
} as const;

const LOGIN_CHECK_TIMEOUT_MS = 10_000;

export interface ContainerOptions {
  /** Where configuration comes from: `process.env` in main.ts, a plain object in tests. */
  readonly env: EnvSource;
  /** Overrides `engine.port`; 0 picks a free port (tests). */
  readonly port?: number;
  /** Added to every `claude` child's environment (tests select a fake scenario this way). */
  readonly runnerEnv?: Readonly<Record<string, string>>;
  readonly logger?: FastifyServerOptions['logger'];
  /** **Tests only** (ADR-0022): replaces the GitHub host, so a flow can open a PR without GitHub. */
  readonly codeHost?: CodeHost;
  /**
   * **Tests only** (ADR-0022): where a task's branch is pushed instead of GitHub, e.g. a
   * `file://` bare repository. Setting it makes the engine push even without a token.
   */
  readonly publisherRemoteUrl?: (repo: { owner: string; name: string }) => string;
}

export interface Container {
  readonly app: Application;
  readonly server: FastifyInstance;
  /** What main.ts hands to `startTimers` (T13). */
  readonly timerDeps: TimerDeps;
  /** Binds the API to the configured listen host and returns its base URL. Runs started after this call can reach it. */
  listen(): Promise<string>;
  /** Stops accepting requests, then releases the config watcher and the database pool. */
  close(): Promise<void>;
}

/** Refuses to start unless `claude` is logged in with the subscription: otherwise runs would not use it (SEC-05). */
export async function assertSubscriptionLogin(binary: string, env: EnvSource): Promise<void> {
  const exec = execFileWith(buildChildEnv(env, { role: 'dispatcher' }));
  let stdout: string;
  try {
    ({ stdout } = await exec(binary, ['auth', 'status', '--json'], {
      timeoutMs: LOGIN_CHECK_TIMEOUT_MS,
    }));
  } catch (error) {
    throw new StartupError(
      `Cannot run "${binary}" to check the login (${error instanceof Error ? error.message : String(error)}). ` +
        'Install Claude Code, or set engine.claudeBinary in jarvis.config.json.',
    );
  }
  let status: { loggedIn?: unknown; authMethod?: unknown };
  try {
    status = JSON.parse(stdout) as typeof status;
  } catch {
    throw new StartupError(
      `"${binary} auth status --json" did not return JSON. Update Claude Code and try again.`,
    );
  }
  if (status.loggedIn !== true) {
    throw new StartupError(
      'Claude Code is not logged in. Run `claude auth login`, then start again.',
    );
  }
  if (status.authMethod !== 'claude.ai') {
    throw new StartupError(
      `Claude Code is logged in with "${String(status.authMethod)}", not with a Claude subscription, ` +
        'so runs would not use the subscription (SEC-05). Run `claude auth login` and choose your Claude account.',
    );
  }
}

/** What stands in for GitHub when `GITHUB_TOKEN` is not set: asking it anything fails with a readable reason. */
const unconfiguredHost = (notConfigured: () => CodeHostError): CodeHost => ({
  snapshot: () => Promise.reject(notConfigured()),
  botLogin: () => Promise.reject(notConfigured()),
  rerunFailedChecks: () => Promise.reject(notConfigured()),
  uploadAttachment: () => Promise.resolve({ ok: false, reason: notConfigured().message }),
  describePullRequest: () => Promise.reject(notConfigured()),
  postComment: () => Promise.resolve({ ok: false, reason: notConfigured().message }),
  editComment: () => Promise.resolve({ ok: false, reason: notConfigured().message }),
  createPullRequest: () => Promise.resolve({ ok: false, reason: notConfigured().message }),
  hasCiWorkflow: () => Promise.reject(notConfigured()),
  canPush: () => Promise.reject(notConfigured()),
  failedCheckLogs: () => Promise.reject(notConfigured()),
});

const unconfiguredCodeHost = unconfiguredHost(notConfigured);
const unconfiguredBitbucket = unconfiguredHost(
  () =>
    new CodeHostError('Bitbucket is not configured: set BITBUCKET_TOKEN in ~/.jarvis/.env.', null),
);

/** Without a token nothing can be pushed; `open_pr` answers `host_unconfigured` before it asks. */
const unconfiguredBranchPublisher: BranchPublisher = {
  headSha: () => Promise.reject(notConfigured()),
  status: () => Promise.reject(notConfigured()),
  diff: () => Promise.reject(notConfigured()),
  instructionChanges: async () => null,
  baseFile: () => Promise.resolve(null),
  mergeBase: () => Promise.reject(notConfigured()),
  withBaseCheckout: () => Promise.reject(notConfigured()),
  push: () =>
    Promise.resolve({ ok: false, reason: 'unreachable', detail: notConfigured().message }),
};

function notConfigured(): CodeHostError {
  return new CodeHostError('GitHub is not configured: set GITHUB_TOKEN in ~/.jarvis/.env.', null);
}

async function connectDatabase(databaseUrl: string): Promise<ReturnType<typeof createPool>> {
  const pool = createPool(databaseUrl);
  try {
    await migrate(pool);
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw new StartupError(
      'Cannot reach Postgres or apply migrations. Start it with `docker compose up -d` and check ' +
        `DATABASE_URL in ~/.jarvis/.env (${error instanceof Error ? error.message : String(error)}).`,
    );
  }
  return pool;
}

/** GitHub host for the configured repo, or null when there is no token or the remote is not on GitHub. */
async function createGitHub(
  env: JarvisEnv,
  config: JarvisConfig,
  logger: ConsoleLogger,
): Promise<GitHubCodeHost | null> {
  if (env.githubToken === undefined) return null;
  const { path, remote } = config.repo;
  const url = await runGit(['remote', 'get-url', remote], { cwd: path }).catch(() => null);
  const ref = defaultGitHubRepo(url, config.repos.allow);
  if (ref !== null) return new GitHubCodeHost({ token: env.githubToken, ...ref });
  logger.warn('neither repo.remote nor repos.allow names a GitHub repository; GitHub is off', {
    remote,
  });
  return null;
}

export async function createContainer(options: ContainerOptions): Promise<Container> {
  const env = loadEnv(options.env);
  const home = jarvisHome(env.jarvisHome);
  await ensureHome(home);

  const provider = new FileConfigProvider(home.configFile);
  const config = provider.load();
  if (config.engine.claudeBinary === 'claude') {
    await assertSubscriptionLogin(config.engine.claudeBinary, options.env);
  }

  const redact = createRedactor([
    env.githubToken ?? '',
    ...(env.bitbucketToken === undefined
      ? []
      : secretsOf({
          token: env.bitbucketToken,
          ...(env.bitbucketEmail === undefined ? {} : { email: env.bitbucketEmail }),
        })),
    env.notionToken ?? '',
    env.heartbeatUrl ?? '',
    env.ntfyUrl ?? '',
  ]);
  const logger = new ConsoleLogger({ redact, level: env.logLevel });
  const pool = await connectDatabase(env.databaseUrl);

  const hub = new SseHub();
  const github = await createGitHub(env, config, logger);
  const bitbucket: BitbucketCredentials | undefined =
    env.bitbucketToken === undefined
      ? undefined
      : {
          token: env.bitbucketToken,
          ...(env.bitbucketEmail === undefined ? {} : { email: env.bitbucketEmail }),
        };
  const hasToken = env.githubToken !== undefined || bitbucket !== undefined;
  const codeHost: CodeHost = new RoutingCodeHost(
    github ?? unconfiguredCodeHost,
    bitbucket === undefined ? unconfiguredBitbucket : new BitbucketCodeHost(bitbucket),
  );
  const port = options.port ?? config.engine.port;
  let apiUrl = `http://${LOOPBACK_HOST}:${port}`;
  // The browser of a UI check must not reach Postgres either (ADR-0028).
  const databasePorts = [Number(new URL(env.databaseUrl).port || 5432)];

  // ADR-0012: a task may target a repo besides the configured default, clone-on-demand.
  const selfRepo = await remoteRepoRef(JARVIS_ROOT, 'origin');
  const defaultRepo = await remoteRepoRef(config.repo.path, config.repo.remote);
  if (selfRepo === null) {
    logger.warn(
      "Jarvis's own checkout has no readable origin; its repository cannot be told apart",
      {
        root: JARVIS_ROOT,
      },
    );
  } else if (defaultRepo !== null && sameRepo(defaultRepo, selfRepo) && !config.repos.allowSelf) {
    // A task without a targetRepo goes to the default repo without passing the resolver.
    throw new Error(
      `repo.path points at Jarvis's own repository (${selfRepo.owner}/${selfRepo.repo}); set repos.allowSelf to allow it`,
    );
  }
  const allowedRepoResolver = new AllowedRepoResolver(
    () => provider.current().repos,
    github ?? unconfiguredCodeHost,
    selfRepo,
  );
  const repoResolver: RepoResolver = {
    resolve: async (ownerSlashName) => {
      const ref = await allowedRepoResolver.resolve(ownerSlashName);
      return {
        owner: ref.owner,
        name: ref.repo,
        ...(ref.host === undefined ? {} : { host: ref.host }),
      };
    },
    defaultRepo: () =>
      defaultRepo === null ? null : { owner: defaultRepo.owner, name: defaultRepo.repo },
  };

  const claudeRunner = new ClaudeCliRunner({
    binary: config.engine.claudeBinary,
    envSource: options.env,
    ...(options.runnerEnv === undefined ? {} : { extraEnv: options.runnerEnv }),
    redact,
    contextFor: (spec: RunSpec) => {
      const current = provider.current();
      return {
        agentDir: AGENT_DIR,
        ownerPluginDir: home.ownerPluginDir,
        attachmentsDir: home.attachmentsDir,
        ownerPluginPresent: existsSync(join(home.ownerPluginDir, '.claude-plugin', 'plugin.json')),
        vendorPluginsDir: home.vendorPluginsDir,
        vendorPluginDirs: vendorPluginDirs(home.vendorPluginsDir),
        runDir: home.runDir(spec.runId),
        config: {
          repo: current.repo,
          allowlist: current.allowlist,
          telemetry: current.telemetry,
          ui: current.ui,
        },
        mcpServer: MCP_SERVER,
        apiUrl,
        protectedPorts: databasePorts,
        connectorsFile: home.mcpServersFile,
        claudeAiConnectors: current.connectors.claudeAi,
        connectorSecrets: {
          ...(env.githubToken === undefined ? {} : { GITHUB_TOKEN: env.githubToken }),
          ...(env.notionToken === undefined ? {} : { NOTION_TOKEN: env.notionToken }),
        },
      };
    },
  });

  // ADR-0039: codex and agy run only inside it; the line tells the owner whether it would work.
  const sandbox = new BwrapSandbox({
    limits: () => config.sandbox,
    protectedPaths: protectedPaths(homedir(), home.root),
    logger,
  });
  void sandbox
    .availability()
    .then((found) =>
      found.available
        ? logger.info('process sandbox is available')
        : logger.warn('process sandbox is unavailable', { reason: found.reason }),
    );

  const codexRunner = new CodexRunner({
    sandbox,
    toolServer: (spec) =>
      jarvisServer(
        { mcpServer: MCP_SERVER, apiUrl },
        spec.role,
        spec.runToken,
      ) as unknown as ToolServer,
    paths: (spec) => {
      const id = spec.taskId ?? spec.threadId;
      // Outside everything codex can write: a link planted there would become a writable mount.
      return {
        artifactsDir: join(home.root, 'tasks', id),
        sessionsDir: join(home.root, 'codex-sessions', id),
      };
    },
    instructions: async (spec) => {
      const rules = await buildSystemPrompt(
        { agentDir: AGENT_DIR } as RunContext,
        'worker',
        spec.taskKind,
      );
      return `${rules}\n\n${await readFile(join(AGENT_DIR, 'prompts/codex.md'), 'utf8')}`;
    },
    skillDirs: [join(AGENT_DIR, 'skills')],
    // A safety cap only: the task limit counts active time, this timer also counts waiting on cards.
    timeoutMs: () => provider.current().limits.taskTimeoutMinutes * 8 * 60_000,
    baseBranch: config.repo.baseBranch,
    env: options.env,
    redact,
    now: () => new Date().toISOString(),
  });
  const agyLogin = defaultLogin();
  const agyAccount = new AgyAccount(sandbox, agyLogin);
  const agy = watchAgyLogin(
    new AgyRunner({
      sandbox,
      toolServer: (spec) =>
        jarvisServer(
          { mcpServer: MCP_SERVER, apiUrl },
          spec.role,
          spec.runToken,
        ) as unknown as ToolServer,
      paths: (spec) => {
        const id = spec.taskId ?? spec.threadId;
        return {
          artifactsDir: join(home.root, 'tasks', id),
          stateDir: join(home.root, 'agy-sessions', id),
        };
      },
      instructions: (spec) =>
        buildSystemPrompt({ agentDir: AGENT_DIR } as RunContext, 'worker', spec.taskKind),
      skillDirs: [join(AGENT_DIR, 'skills')],
      timeoutMs: () => provider.current().limits.taskTimeoutMinutes * 8 * 60_000,
      baseBranch: config.repo.baseBranch,
      env: options.env,
      redact,
      now: () => new Date().toISOString(),
      login: agyLogin,
      account: agyAccount,
    }),
    () => agyAccount.renew(),
  );
  // One runner per executor; a spec without a provider is claude's.
  const runners = { claude: claudeRunner, codex: codexRunner, agy: agy.runner };
  const runner: AgentRunner = {
    start: (spec, listener) => runners[spec.provider ?? 'claude'].start(spec, listener),
  };

  const uow = new PgUnitOfWork(createDatabase(pool));
  const executorState: ExecutorStates = async (name) => {
    if (name === 'claude') return {};
    if (name === 'codex') {
      const found = await sandbox.availability();
      if (!found.available) return { unavailable: `Sandbox is unavailable: ${found.reason}` };
      if (!(await hasLogin(defaultAuthFile()))) return { unavailable: 'Codex is not logged in' };
    } else {
      if (agy.expired()) return { unavailable: 'agy login has expired' };
      const found = await agyAvailability(sandbox, agyLogin);
      if (!found.available) return { unavailable: found.reason };
    }
    // Neither has a reviewer subagent, so the engine's cross-review has to be their gate.
    if (provider.current().review === undefined) {
      return { unavailable: 'Needs the `review` section in the config' };
    }
    const group = quotaGroup(name, provider.current().agy.model);
    const limits = await uow.run((tx) => tx.providerLimits.get(name, group));
    const now = new Date().toISOString();
    const until = [limits?.fiveHour, limits?.sevenDay, limits?.thirtyDay]
      .flatMap((window) =>
        window && window.utilization >= 1 && window.resetsAt > now ? [window.resetsAt] : [],
      )
      .sort()
      .at(-1);
    return until === undefined ? {} : { limitedUntil: until };
  };

  const providers: ModelProviders = {
    claude: new ClaudeModelProvider({
      binary: config.engine.claudeBinary,
      envSource: options.env,
      agentDir: AGENT_DIR,
      attachmentsDir: home.attachmentsDir,
      redact,
    }),
    codex: new CodexModelProvider({
      sandbox,
      saveLimits: (limits) =>
        uow.run(async (tx) => {
          const stored = await tx.providerLimits.get('codex');
          await tx.providerLimits.save('codex', mergeSubscriptionLimits(stored, limits));
        }),
      redact,
      now: () => new Date().toISOString(),
    }),
    agy: new AgyModelProvider({
      sandbox,
      saveLimits: (limits) =>
        uow.run(async (tx) => {
          const stored = await tx.providerLimits.get('agy', limits.group);
          await tx.providerLimits.save('agy', mergeSubscriptionLimits(stored, limits));
        }),
      redact,
      now: () => new Date().toISOString(),
    }),
  };

  const configStatus: ConfigStatus = {
    path: () => home.configFile,
    loadedAt: () => provider.loadedAt(),
    lastError: () => provider.lastError(),
  };
  provider.onChange(() => {
    void hub.publish({ type: 'config' });
    void hub.publish({ type: 'overview' });
  });

  const clock = new SystemClock();
  const now = () => new Date().toISOString();
  const sandboxed = async (): Promise<string | null> => {
    const found = await sandbox.availability();
    return found.available ? null : `Sandbox is unavailable: ${found.reason}`;
  };
  const save = (name: 'codex' | 'agy', limits: SubscriptionLimits) =>
    uow.run(async (tx) => {
      const stored = await tx.providerLimits.get(name, limits.group);
      await tx.providerLimits.save(name, mergeSubscriptionLimits(stored, limits));
    });
  const poller = new LimitsPoller({
    clock,
    claude: () => {
      const last = connections.last('claude');
      return last?.status === 'failed' ? last.summary : null;
    },
    changed: () => void hub.publish({ type: 'overview' }),
    sources: {
      codex: {
        unavailable: async () =>
          (await sandboxed()) ??
          ((await hasLogin(defaultAuthFile())) ? null : 'Codex is not logged in'),
        refresh: async () => {
          const reply = await new CodexAccount(sandbox, defaultAuthFile()).limits();
          const found = reply.status === 'ok' ? readCodexLimits(reply.result, now()) : null;
          if (found === null) throw new Error('codex gave no limits');
          await save('codex', found.limits);
        },
      },
      agy: {
        unavailable: async () => {
          if (agy.dead()) return 'agy login has expired';
          const found = await agyAvailability(sandbox, agyLogin);
          return found.available ? null : found.reason;
        },
        refresh: async () => {
          const reply = await agyAccount.usage();
          const found = reply.status === 'ok' ? readAllLimits(reply.result, now()) : [];
          if (found.length === 0) throw new Error('agy gave no limits');
          for (const limits of found) await save('agy', limits);
        },
      },
    },
  });
  const connections = createConnectionChecks({
    codex: {
      unavailable: sandboxed,
      hasLogin: () => hasLogin(defaultAuthFile()),
      version: (signal) => new CodexAccount(sandbox, defaultAuthFile()).version(signal),
      account: (signal) => new CodexAccount(sandbox, defaultAuthFile()).account(signal),
    },
    agy: {
      unavailable: sandboxed,
      hasLogin: () => hasAgyLogin(agyLogin),
      version: (signal) => agyAccount.version(signal),
      usage: async (signal) => {
        const reply = await agyAccount.usage(signal);
        return reply.status === 'ok'
          ? { status: 'ok' }
          : { status: 'error', expired: isAgyLoginError(reply) };
      },
    },
    config: provider,
    env: options.env,
    github,
    clock,
  });
  // ADR-0026: the engine owns the UI check's containers; a leftover from a previous engine dies here.
  const devServers = new DockerDevServer({
    ui: () => provider.current().ui,
    logger,
    env: options.env,
    browserMissing: () => uiBrowserMissing(options.env),
  });
  await devServers.recover();

  // ADR-0022: the engine's own git. Without a token (and no test seam) it cannot push.
  const branchPublisher: BranchPublisher =
    !hasToken && options.publisherRemoteUrl === undefined
      ? unconfiguredBranchPublisher
      : new GitBranchPublisher({
          token: env.githubToken ?? '',
          ...(bitbucket === undefined ? {} : { bitbucket }),
          worktreesDir: join(home.root, 'worktrees'),
          baseBranch: config.repo.baseBranch,
          remote: config.repo.remote,
          env: options.env,
          ...(options.publisherRemoteUrl === undefined
            ? {}
            : { remoteUrl: options.publisherRemoteUrl }),
        });

  // ADR-0025: the owner's own plugin is written only through the HTTP API's use cases.
  const ownerPlugin = new FileOwnerPluginStore({
    pluginDir: home.ownerPluginDir,
    backupsDir: home.pluginBackupsDir,
  });
  const capabilities = new FileCapabilityCatalog({
    agentDir: AGENT_DIR,
    ownerPluginDir: home.ownerPluginDir,
    reposRoot: join(home.root, 'repos'),
    allowedRepos: () => provider.current().repos.allow,
    mcpServers: () =>
      listMcpServers({
        config: provider.current(),
        mcpServer: MCP_SERVER,
        apiUrl,
        connectorsFile: home.mcpServersFile,
        claudeAiConnectors: provider.current().connectors.claudeAi,
      }),
  });

  const artifactStore = new FileArtifactStore(join(home.root, 'tasks'));
  // Codex and agy session files live beside the artifacts and go with them.
  const removeArtifacts = artifactStore.remove.bind(artifactStore);
  artifactStore.remove = async (taskId) => {
    await rm(join(home.root, 'codex-sessions', taskId), { recursive: true, force: true });
    await rm(join(home.root, 'agy-sessions', taskId), { recursive: true, force: true });
    await rm(join(home.root, 'agy-sessions', `${taskId}.unsent`), { force: true });
    await removeArtifacts(taskId);
  };

  const app = createApplication({
    // The adapter wired above (`runner`) is what makes a provider an executor.
    providerRegistry: [
      {
        name: 'claude',
        label: 'Claude',
        capabilities: ['review', 'execute', 'resume', 'approvals', 'limits'],
      },
      {
        name: 'codex',
        label: 'Codex',
        capabilities: ['review', 'execute', 'resume', 'approvals', 'limits'],
      },
      {
        name: 'agy',
        label: 'Antigravity',
        capabilities: ['review', 'execute', 'resume', 'approvals', 'limits'],
      },
    ],
    executorState,
    limitsPoller: poller,
    executorLoginExpired: (name) => name === 'agy' && agy.expired(),
    redact,
    uow,
    ids: new CryptoIdGenerator(),
    clock,
    logger,
    config: provider,
    worktrees: new GitWorktreeManager({
      repoPath: config.repo.path,
      remote: config.repo.remote,
      baseBranch: config.repo.baseBranch,
      baseBranchFor: (target) => baseBranchOf(provider.current(), repoSlug(target)),
      worktreesDir: join(home.root, 'worktrees'),
      ...(!hasToken
        ? {}
        : {
            targetRepos: {
              resolver: allowedRepoResolver,
              reposRoot: join(home.root, 'repos'),
              token: env.githubToken ?? '',
              ...(bitbucket === undefined ? {} : { bitbucket }),
            },
          }),
    }),
    artifacts: artifactStore,
    attachments: new FileAttachmentStore(home.attachmentsDir),
    devServers,
    capabilities,
    ownerPlugin,
    codeHost: options.codeHost ?? codeHost,
    checkRunner: new SandboxCheckRunner({
      host: new ShellCheckRunner({ env: options.env }),
      sandbox,
      path: options.env['PATH'],
      allowHosts: ['registry.npmjs.org'],
    }),
    branchPublisher,
    hostConfigured: options.codeHost !== undefined || hasToken,
    repos: repoResolver,
    runner,
    providers,
    profile: new FileProfileStore(home.userFile, {
      backupsKept: () => provider.current().memory.backupsKept,
    }),
    configStatus,
    repoInfo: new AgentsMdRepoInfo(),
    profileFiles: new FileProfileFiles({
      soul: join(AGENT_DIR, 'SOUL.md'),
      user: home.userFile,
    }),
    connections,
    database: new PgDatabasePing(pool),
    version: readEngineVersion(),
    subscriptionPlan: claudePlanSource(options.env),
    owner: new WebOwnerChannel(hub),
    ...(env.ntfyUrl === undefined ? {} : { notifier: new NtfyNotifier(env.ntfyUrl) }),
    events: hub,
  });

  const server = buildServer(app, {
    stream: hub,
    redact,
    allowedOrigins: env.allowedOrigins,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  });

  return {
    app,
    server,
    timerDeps: {
      config: provider,
      onConfigChange: (listener) => provider.onChange(() => listener()),
      logger,
      checks: connections,
      ...(env.heartbeatUrl === undefined ? {} : { heartbeat: new HttpHeartbeat(env.heartbeatUrl) }),
    },
    async listen() {
      try {
        await server.listen({ host: env.listenHost, port });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
          throw new StartupError(
            `Port ${port} is already in use. Stop the other process or change engine.port in jarvis.config.json.`,
          );
        }
        throw error;
      }
      const address = server.addresses()[0];
      apiUrl = `http://${LOOPBACK_HOST}:${address?.port ?? port}`;
      return apiUrl;
    },
    async close() {
      await server.close();
      // Before the pool: a dev server must never outlive the engine that leased it (AC-13).
      await devServers.stopAll();
      provider.close();
      await pool.end();
    },
  };
}
