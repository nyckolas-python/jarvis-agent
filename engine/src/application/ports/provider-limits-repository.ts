import type { ProviderName } from '@jarvis/shared';
import type { SubscriptionLimits } from '../../domain/index.js';

/** The latest limits each provider reported; one value per provider that is overwritten. */
export interface ProviderLimitsRepository {
  /** Overwrites the windows `next` has. */
  save(provider: ProviderName, next: SubscriptionLimits): Promise<void>;
  get(provider: ProviderName): Promise<SubscriptionLimits | null>;
}
