import { z } from 'zod';
import { ProviderNameSchema } from '../review.js';

/** A provider that can execute a task: the engine has an execution adapter for it (ADR-0038). */
export const ExecutorDtoSchema = z.object({
  name: ProviderNameSchema,
  label: z.string(),
  /** Used when the owner made no choice. */
  isDefault: z.boolean(),
});
export type ExecutorDto = z.infer<typeof ExecutorDtoSchema>;

/** `GET /api/providers` */
export const ProvidersDtoSchema = z.object({ executors: z.array(ExecutorDtoSchema) });
export type ProvidersDto = z.infer<typeof ProvidersDtoSchema>;
