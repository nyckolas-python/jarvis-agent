/**
 * ADR-0039: runs a foreign CLI (codex, agy) isolated from the host. It sees only the paths and
 * variables listed here and reaches only `allowHosts`; where that cannot be guaranteed it does not
 * run at all.
 */
export interface SandboxMount {
  readonly source: string;
  /** Path inside the sandbox; the same as `source` when left out. */
  readonly target?: string;
  readonly writable?: boolean;
}

export interface SandboxRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  /** The only variables the process gets. Credentials are rejected. */
  readonly env: Readonly<Record<string, string>>;
  readonly mounts: readonly SandboxMount[];
  /** Exact host names the process may open a TLS tunnel to. */
  readonly allowHosts: readonly string[];
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface SandboxExit {
  readonly code: number | null;
  readonly signal: string | null;
  readonly reason: 'exited' | 'timeout' | 'aborted';
  /** `host:port` targets the proxy turned away. */
  readonly refused: readonly string[];
}

export interface SandboxProcess {
  readonly stdin: NodeJS.WritableStream;
  /** Read both outputs: `done` waits for them to close. */
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  readonly done: Promise<SandboxExit>;
  kill(): void;
}

export type SandboxAvailability =
  { readonly available: true } | { readonly available: false; readonly reason: string };

export type SandboxLaunch =
  | { readonly status: 'ok'; readonly process: SandboxProcess }
  | { readonly status: 'unavailable'; readonly reason: string };

export interface ProcessSandbox {
  availability(): Promise<SandboxAvailability>;
  /** Throws on a request that would expose a credential; `unavailable` when it cannot isolate. */
  start(request: SandboxRequest): Promise<SandboxLaunch>;
}
