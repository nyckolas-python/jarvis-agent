import type { ProviderName, ProvidersDto } from '@jarvis/shared';
import { DEFAULT_PROVIDER, executorsOf, type Provider } from '../../domain/index.js';

/** What can keep an executor from running right now. */
export interface ExecutorState {
  readonly unavailable?: string;
  readonly limitedUntil?: string;
}

export type ExecutorStates = (name: ProviderName) => Promise<ExecutorState>;

/** The providers the owner can pick as a task's executor. */
export class GetProviders {
  constructor(
    private readonly deps: {
      readonly providerRegistry: readonly Provider[];
      readonly executorState?: ExecutorStates;
    },
  ) {}

  async execute(): Promise<ProvidersDto> {
    return {
      executors: await Promise.all(
        executorsOf(this.deps.providerRegistry).map(async ({ name, label }) => ({
          name,
          label,
          isDefault: name === DEFAULT_PROVIDER,
          ...(await this.deps.executorState?.(name)),
        })),
      ),
    };
  }
}
