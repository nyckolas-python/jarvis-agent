CREATE TABLE "provider_limits" (
	"provider" text NOT NULL,
	"group" text NOT NULL,
	"window" text NOT NULL,
	"used_percent" double precision NOT NULL,
	"resets_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"source" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "provider_limits_provider_group_window_pk" PRIMARY KEY("provider","group","window"),
	CONSTRAINT "provider_limits_provider_check" CHECK ("provider" in ('claude', 'codex', 'agy'))
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "provider" text DEFAULT 'claude' NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "provider" text DEFAULT 'claude' NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "provider_session_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "provider" text DEFAULT 'claude' NOT NULL;--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "provider" text;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_provider_check" CHECK ("provider" in ('claude', 'codex', 'agy'));--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_provider_check" CHECK ("provider" in ('claude', 'codex', 'agy'));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_provider_check" CHECK ("provider" in ('claude', 'codex', 'agy'));--> statement-breakpoint
-- Hand-written (ADR-0038): carry existing data over before 0015 drops the old column and table.
UPDATE "sessions" SET "provider_session_id" = "claude_session_id";--> statement-breakpoint
INSERT INTO "provider_limits" ("provider", "group", "window", "used_percent", "resets_at", "status", "source", "observed_at")
SELECT 'claude', 'subscription', w."name", (w."data"->>'utilization')::double precision * 100, (w."data"->>'resetsAt')::timestamptz, w."data"->>'status', 'run', l."observed_at"
FROM "subscription_limits" l
CROSS JOIN LATERAL (VALUES ('five_hour', l."five_hour"), ('seven_day', l."seven_day")) AS w("name", "data")
WHERE jsonb_typeof(w."data") = 'object';
