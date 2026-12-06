CREATE TYPE "public"."analysis_error_kind" AS ENUM('provider_error', 'timeout', 'invalid_json', 'schema_violation', 'interrupted');--> statement-breakpoint
CREATE TYPE "public"."feedback_status" AS ENUM('RECEIVED', 'ANALYZING', 'DONE', 'FAILED');--> statement-breakpoint
CREATE TABLE "feedback" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"content" text NOT NULL,
	"content_hash" text NOT NULL,
	"status" "feedback_status" DEFAULT 'RECEIVED' NOT NULL,
	"analysis" jsonb,
	"raw_response" text,
	"error_kind" "analysis_error_kind",
	"error_message" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"claimed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "feedback_done_iff_analysis" CHECK (("feedback"."status" = 'DONE') = ("feedback"."analysis" IS NOT NULL)),
	CONSTRAINT "feedback_done_has_no_error" CHECK ("feedback"."status" <> 'DONE' OR "feedback"."error_kind" IS NULL),
	CONSTRAINT "feedback_failed_has_error" CHECK ("feedback"."status" <> 'FAILED' OR "feedback"."error_kind" IS NOT NULL),
	CONSTRAINT "feedback_analyzing_is_claimed" CHECK ("feedback"."status" <> 'ANALYZING' OR "feedback"."claimed_at" IS NOT NULL),
	CONSTRAINT "feedback_attempt_count_nonnegative" CHECK ("feedback"."attempt_count" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "feedback_content_hash_key" ON "feedback" USING btree ("content_hash");--> statement-breakpoint
CREATE INDEX "feedback_received_queue_idx" ON "feedback" USING btree ("created_at") WHERE "feedback"."status" = 'RECEIVED';--> statement-breakpoint
CREATE INDEX "feedback_analyzing_lease_idx" ON "feedback" USING btree ("claimed_at") WHERE "feedback"."status" = 'ANALYZING';--> statement-breakpoint
CREATE INDEX "feedback_list_idx" ON "feedback" USING btree ("created_at" DESC NULLS LAST,"id" DESC NULLS LAST);