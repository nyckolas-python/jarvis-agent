CREATE TABLE "review_findings" (
	"task_id" text NOT NULL,
	"seq" integer NOT NULL,
	"role" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"severity" text NOT NULL,
	"category" text NOT NULL,
	"file" text NOT NULL,
	"start_line" integer NOT NULL,
	"end_line" integer NOT NULL,
	"description" text NOT NULL,
	"status" text NOT NULL,
	"first_round" integer NOT NULL,
	"last_round" integer NOT NULL,
	"reopened" boolean DEFAULT false NOT NULL,
	"duplicate_of" text,
	CONSTRAINT "review_findings_task_id_seq_pk" PRIMARY KEY("task_id","seq"),
	CONSTRAINT "review_findings_role_check" CHECK ("role" in ('spec', 'bugs')),
	CONSTRAINT "review_findings_severity_check" CHECK ("severity" in ('must', 'should', 'consider')),
	CONSTRAINT "review_findings_status_check" CHECK ("status" in ('open', 'fixed', 'disputed', 'duplicate'))
);
--> statement-breakpoint
CREATE TABLE "review_rounds" (
	"id" text PRIMARY KEY NOT NULL,
	"ord" bigserial NOT NULL,
	"task_id" text NOT NULL,
	"number" integer NOT NULL,
	"head_sha" text NOT NULL,
	"status" text NOT NULL,
	"verdict" text,
	"reviewers" jsonb NOT NULL,
	"tokens_input" bigint DEFAULT 0 NOT NULL,
	"tokens_output" bigint DEFAULT 0 NOT NULL,
	"tokens_cache_read" bigint DEFAULT 0 NOT NULL,
	"tokens_cache_write" bigint DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	CONSTRAINT "review_rounds_status_check" CHECK ("status" in ('closed', 'incomplete')),
	CONSTRAINT "review_rounds_verdict_check" CHECK ("review_rounds"."verdict" is null or "verdict" in ('pass', 'fail'))
);
--> statement-breakpoint
ALTER TABLE "review_findings" ADD CONSTRAINT "review_findings_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_rounds" ADD CONSTRAINT "review_rounds_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "review_findings_file_idx" ON "review_findings" USING btree ("category","file");--> statement-breakpoint
CREATE INDEX "review_rounds_task_idx" ON "review_rounds" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "review_rounds_started_at_idx" ON "review_rounds" USING btree ("started_at");