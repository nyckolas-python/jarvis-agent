import type { ProvidersDto } from '@jarvis/shared';
import { DEFAULT_PROVIDER, executorsOf, type Provider } from '../../domain/index.js';

/** The providers the owner can pick as a task's executor. */
export class GetProviders {
  constructor(private readonly deps: { readonly providerRegistry: readonly Provider[] }) {}

  execute(): ProvidersDto {
    return {
      executors: executorsOf(this.deps.providerRegistry).map(({ name, label }) => ({
        name,
        label,
        isDefault: name === DEFAULT_PROVIDER,
      })),
    };
  }
}
