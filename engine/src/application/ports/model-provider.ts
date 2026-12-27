import type { ProviderName, TokenUsage } from '@jarvis/shared';

/**
 * ADR-0037: one request to a model, one JSON answer. Not the worker's long session (`AgentRunner`):
 * no resume, no owner input, no MCP and no way to change anything.
 */
export interface ModelRequest {
  /** The directory the model may read. */
  readonly cwd: string;
  readonly prompt: string;
  /** JSON Schema the answer must match; the caller still validates what comes back. */
  readonly jsonSchema: Readonly<Record<string, unknown>>;
  readonly model: string;
  readonly timeoutMs: number;
  /** Aborted when nobody waits for the answer any more. */
  readonly signal?: AbortSignal;
}

export type ModelFailure = 'not_logged_in' | 'quota' | 'malformed' | 'timeout' | 'unavailable';

/** `tokens` is null when the provider did not report them: unknown is not zero. */
export type ModelResult = { readonly tokens: TokenUsage | null } & (
  | { readonly status: 'ok'; readonly output: unknown }
  | {
      readonly status: ModelFailure;
      readonly detail: string;
      /** When the quota comes back, if the provider said. */
      readonly resetsAt?: string;
    }
);

export interface ModelProvider {
  run(request: ModelRequest): Promise<ModelResult>;
}

export type ModelProviders = Partial<Readonly<Record<ProviderName, ModelProvider>>>;
