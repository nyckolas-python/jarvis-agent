import type { ProviderName } from '@jarvis/shared';

export type ProviderCapability = 'review' | 'execute' | 'resume' | 'approvals' | 'limits';

/** One provider the engine has an adapter for; `capabilities` says what that adapter can do. */
export interface Provider {
  readonly name: ProviderName;
  readonly label: string;
  readonly capabilities: readonly ProviderCapability[];
}

/** Used when the owner made no choice, and for the dispatcher. */
export const DEFAULT_PROVIDER: ProviderName = 'claude';

export function executorsOf(providers: readonly Provider[]): readonly Provider[] {
  return providers.filter((provider) => provider.capabilities.includes('execute'));
}
