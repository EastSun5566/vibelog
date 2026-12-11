-- Retires V2 design data without dropping anything the previous release still selects.
-- The V2 tables and columns are dropped by the next migration, once no running code reads them.

-- Operations queued by the V2 editor: all finished long ago, and nothing can run them.
DELETE FROM "operations" WHERE "type" IN ('generate_design','apply_design','activate_design');--> statement-breakpoint
ALTER TABLE "operations" DROP CONSTRAINT "operations_type_check";--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operations_type_check" CHECK ("operations"."type" in ('sync','publish','design_generation'));--> statement-breakpoint

-- /@name previews built by V2: expire them past the prune window, so the next maintenance run
-- deletes them with their stored builds. A visit before that rebuilds the preview with V3.
UPDATE "profile_previews" SET "expires_at" = now() - interval '8 days'
  WHERE "design" IS NOT NULL AND "state" IN ('ready','failed');--> statement-breakpoint
ALTER TABLE "profile_previews" DROP CONSTRAINT "profile_previews_design_source_check";--> statement-breakpoint

-- A V2 draft artifact is no longer anyone's draft; release artifacts are kept.
UPDATE "artifacts" SET "state" = 'cleanup_pending'
  WHERE "kind" = 'draft'
    AND "id" IN (SELECT "draft_artifact_id" FROM "blogs" WHERE "draft_artifact_id" IS NOT NULL)
    AND "id" NOT IN (SELECT "artifact_id" FROM "published_releases");--> statement-breakpoint
UPDATE "blogs" SET "draft_artifact_id" = NULL, "draft_design_revision_id" = NULL
  WHERE "draft_artifact_id" IS NOT NULL OR "draft_design_revision_id" IS NOT NULL;--> statement-breakpoint

-- Releases from before V3 stay servable and restorable; they stop naming their V2 theme.
ALTER TABLE "published_releases" DROP CONSTRAINT "published_releases_v3_check";--> statement-breakpoint
ALTER TABLE "published_releases" DROP CONSTRAINT "published_releases_theme_revision_id_theme_revisions_id_fk";--> statement-breakpoint
ALTER TABLE "published_releases" ADD CONSTRAINT "published_releases_v3_check" CHECK (case when "published_releases"."engine_version" is null then "published_releases"."content_snapshot_id" is null and "published_releases"."design_revision_v3_id" is null and "published_releases"."manifest_hash" is null else "published_releases"."content_snapshot_id" is not null and "published_releases"."design_revision_v3_id" is not null and "published_releases"."manifest_hash" is not null and "published_releases"."manifest_hash" ~ '^[0-9a-f]{64}$' end);
