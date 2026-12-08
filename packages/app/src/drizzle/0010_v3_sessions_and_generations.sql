CREATE TABLE "design_generation_events" (
	"generation_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"event" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "design_generation_events_generation_id_seq_pk" PRIMARY KEY("generation_id","seq"),
	CONSTRAINT "design_generation_events_seq_check" CHECK ("design_generation_events"."seq" > 0)
);
--> statement-breakpoint
CREATE TABLE "design_generations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"blog_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"status" text NOT NULL,
	"generation" jsonb NOT NULL,
	"cancel_requested" boolean DEFAULT false NOT NULL,
	"last_seq" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "design_generations_status_check" CHECK ("design_generations"."status" in ('queued','running','completed','failed','cancelled'))
);
--> statement-breakpoint
CREATE TABLE "preview_sessions_v3" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"blog_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"version" integer NOT NULL,
	"session" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "preview_sessions_v3_version_check" CHECK ("preview_sessions_v3"."version" >= 0)
);
--> statement-breakpoint
ALTER TABLE "published_releases" ADD COLUMN "file_count" integer;--> statement-breakpoint
ALTER TABLE "published_releases" ADD COLUMN "total_bytes" bigint;--> statement-breakpoint
ALTER TABLE "design_generation_events" ADD CONSTRAINT "design_generation_events_generation_id_design_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."design_generations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_generations" ADD CONSTRAINT "design_generations_blog_id_blogs_id_fk" FOREIGN KEY ("blog_id") REFERENCES "public"."blogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_generations" ADD CONSTRAINT "design_generations_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preview_sessions_v3" ADD CONSTRAINT "preview_sessions_v3_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preview_sessions_v3" ADD CONSTRAINT "preview_sessions_v3_blog_id_blogs_id_fk" FOREIGN KEY ("blog_id") REFERENCES "public"."blogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "design_generations_one_unfinished" ON "design_generations" USING btree ("blog_id") WHERE "design_generations"."status" in ('queued','running');--> statement-breakpoint
CREATE INDEX "design_generations_finished_idx" ON "design_generations" USING btree ("finished_at");--> statement-breakpoint
CREATE UNIQUE INDEX "preview_sessions_v3_token_unique" ON "preview_sessions_v3" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "preview_sessions_v3_expires_idx" ON "preview_sessions_v3" USING btree ("expires_at");