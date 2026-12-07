CREATE TABLE "blog_v3_state" (
	"blog_id" uuid PRIMARY KEY NOT NULL,
	"content_snapshot_id" uuid,
	"draft_design_revision_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "content_snapshots" (
	"id" uuid PRIMARY KEY NOT NULL,
	"blog_id" uuid NOT NULL,
	"snapshot_hash" text NOT NULL,
	"artifact_id" uuid NOT NULL,
	"schema_version" integer NOT NULL,
	"post_count" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_snapshots_blog_id_unique" UNIQUE("blog_id","id"),
	CONSTRAINT "content_snapshots_hash_check" CHECK ("content_snapshots"."snapshot_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "content_snapshots_post_count_check" CHECK ("content_snapshots"."post_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "design_revisions_v3" (
	"id" uuid PRIMARY KEY NOT NULL,
	"blog_id" uuid NOT NULL,
	"parent_id" uuid,
	"workspace_hash" text NOT NULL,
	"engine_version" text NOT NULL,
	"source" text NOT NULL,
	"prompt" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "design_revisions_v3_blog_id_unique" UNIQUE("blog_id","id"),
	CONSTRAINT "design_revisions_v3_source_check" CHECK ("design_revisions_v3"."source" in ('system','ai','manual','agent'))
);
--> statement-breakpoint
CREATE TABLE "design_workspaces" (
	"hash" text PRIMARY KEY NOT NULL,
	"files" jsonb NOT NULL,
	"bytes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "design_workspaces_hash_check" CHECK ("design_workspaces"."hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "design_workspaces_bytes_check" CHECK ("design_workspaces"."bytes" between 0 and 524288)
);
--> statement-breakpoint
ALTER TABLE "artifacts" DROP CONSTRAINT "artifacts_kind_check";--> statement-breakpoint
ALTER TABLE "published_releases" ADD COLUMN "engine_version" text;--> statement-breakpoint
ALTER TABLE "published_releases" ADD COLUMN "content_snapshot_id" uuid;--> statement-breakpoint
ALTER TABLE "published_releases" ADD COLUMN "design_revision_v3_id" uuid;--> statement-breakpoint
ALTER TABLE "blog_v3_state" ADD CONSTRAINT "blog_v3_state_blog_id_blogs_id_fk" FOREIGN KEY ("blog_id") REFERENCES "public"."blogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "blog_v3_state" ADD CONSTRAINT "blog_v3_state_content_snapshot_fk" FOREIGN KEY ("blog_id","content_snapshot_id") REFERENCES "public"."content_snapshots"("blog_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "blog_v3_state" ADD CONSTRAINT "blog_v3_state_draft_design_fk" FOREIGN KEY ("blog_id","draft_design_revision_id") REFERENCES "public"."design_revisions_v3"("blog_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_snapshots" ADD CONSTRAINT "content_snapshots_blog_id_blogs_id_fk" FOREIGN KEY ("blog_id") REFERENCES "public"."blogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_snapshots" ADD CONSTRAINT "content_snapshots_artifact_id_artifacts_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "public"."artifacts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_revisions_v3" ADD CONSTRAINT "design_revisions_v3_blog_id_blogs_id_fk" FOREIGN KEY ("blog_id") REFERENCES "public"."blogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_revisions_v3" ADD CONSTRAINT "design_revisions_v3_workspace_hash_design_workspaces_hash_fk" FOREIGN KEY ("workspace_hash") REFERENCES "public"."design_workspaces"("hash") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_revisions_v3" ADD CONSTRAINT "design_revisions_v3_parent_fk" FOREIGN KEY ("blog_id","parent_id") REFERENCES "public"."design_revisions_v3"("blog_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "content_snapshots_blog_hash_unique" ON "content_snapshots" USING btree ("blog_id","snapshot_hash");--> statement-breakpoint
CREATE INDEX "design_revisions_v3_blog_idx" ON "design_revisions_v3" USING btree ("blog_id","created_at");--> statement-breakpoint
ALTER TABLE "published_releases" ADD CONSTRAINT "published_releases_content_snapshot_fk" FOREIGN KEY ("blog_id","content_snapshot_id") REFERENCES "public"."content_snapshots"("blog_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "published_releases" ADD CONSTRAINT "published_releases_design_v3_fk" FOREIGN KEY ("blog_id","design_revision_v3_id") REFERENCES "public"."design_revisions_v3"("blog_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_kind_check" CHECK ("artifacts"."kind" in ('source','draft','release','content'));--> statement-breakpoint
ALTER TABLE "published_releases" ADD CONSTRAINT "published_releases_v3_check" CHECK (("published_releases"."engine_version" is null) = ("published_releases"."content_snapshot_id" is null) and ("published_releases"."engine_version" is null) = ("published_releases"."design_revision_v3_id" is null));