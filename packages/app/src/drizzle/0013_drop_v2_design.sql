-- Drops the V2 design data that 0012 retired. No code since 0012 reads any of it.
-- Nothing dropped here can be rebuilt; see "Retiring V2 data" in the infra runbook.

DROP TABLE "preview_sessions";--> statement-breakpoint
ALTER TABLE "published_releases" DROP COLUMN "theme_revision_id";--> statement-breakpoint
DROP TABLE "theme_revisions";--> statement-breakpoint
ALTER TABLE "blogs" DROP COLUMN "draft_artifact_id";--> statement-breakpoint
ALTER TABLE "blogs" DROP COLUMN "draft_design_revision_id";--> statement-breakpoint
ALTER TABLE "profile_previews" DROP COLUMN "design";--> statement-breakpoint
ALTER TABLE "profile_previews" DROP COLUMN "design_source";
