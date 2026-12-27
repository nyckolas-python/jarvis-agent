import { z } from 'zod';

/** ADR-0037: cross-review by named providers, with a findings register the engine owns. */

/** `spec` checks the specification and business logic, `bugs` hunts defects and edge cases. */
export const ReviewRoleSchema = z.enum(['spec', 'bugs']);
export type ReviewRole = z.infer<typeof ReviewRoleSchema>;
export const REVIEW_ROLES = ReviewRoleSchema.options;

export const ProviderNameSchema = z.enum(['claude', 'codex', 'agy']);
export type ProviderName = z.infer<typeof ProviderNameSchema>;

export const FindingSeveritySchema = z.enum(['must', 'should', 'consider']);
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;

export const FindingCategorySchema = z.enum([
  'spec',
  'logic',
  'edge-case',
  'error-handling',
  'concurrency',
  'security',
  'data',
  'architecture',
  'tests',
  'other',
]);
export type FindingCategory = z.infer<typeof FindingCategorySchema>;

export const FindingStatusSchema = z.enum(['open', 'fixed', 'disputed', 'duplicate']);
export type FindingStatus = z.infer<typeof FindingStatusSchema>;

export const FindingIdSchema = z.string().regex(/^F-[1-9]\d*$/);

export const ReportedFindingSchema = z
  .strictObject({
    severity: FindingSeveritySchema,
    category: FindingCategorySchema,
    /** Relative to the repository root. */
    file: z.string().min(1).max(500),
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
    description: z.string().min(1).max(2000),
  })
  .refine((f) => f.endLine >= f.startLine, 'endLine is before startLine');
export type ReportedFinding = z.infer<typeof ReportedFindingSchema>;

/** One conclusion about an open finding of an earlier round. */
export const FindingConclusionSchema = z.strictObject({
  id: FindingIdSchema,
  conclusion: z.enum(['still_present', 'fixed', 'disputed', 'duplicate_of']),
  /** Required with `duplicate_of`, null otherwise. */
  duplicateOf: FindingIdSchema.nullable(),
});
export type FindingConclusion = z.infer<typeof FindingConclusionSchema>;

/** What a reviewer must answer with. Its JSON schema is handed to the provider. */
export const ReviewerAnswerSchema = z.strictObject({
  findings: z.array(ReportedFindingSchema).max(100),
  /** Exactly one per open finding the reviewer was given; empty in round 1. */
  conclusions: z.array(FindingConclusionSchema).max(500),
});
export type ReviewerAnswer = z.infer<typeof ReviewerAnswerSchema>;
