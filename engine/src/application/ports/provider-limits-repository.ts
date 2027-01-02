import type { ProviderName } from '@jarvis/shared';
import type { LimitGroup, SubscriptionLimits } from '../../domain/index.js';

/** The latest limits each provider reported; one value per quota group that is overwritten. */
export interface ProviderLimitsRepository {
  /** Overwrites the windows `next` has, in the group it names. */
  save(provider: ProviderName, next: SubscriptionLimits): Promise<void>;
  get(provider: ProviderName, group?: LimitGroup): Promise<SubscriptionLimits | null>;
}
