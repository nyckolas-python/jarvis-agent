/**
 * The hosts each foreign CLI may reach (ADR-0039). Telemetry and avatar hosts are left out on
 * purpose; the token refresh hosts are inferred and get confirmed when the adapters arrive.
 */
export const EGRESS_PROFILES = {
  codex: ['chatgpt.com', 'auth.openai.com'],
  agy: [
    'daily-cloudcode-pa.googleapis.com',
    'aicode.googleapis.com',
    'www.googleapis.com',
    'oauth2.googleapis.com',
  ],
} as const;
