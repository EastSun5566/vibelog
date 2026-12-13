-- Removes releases from before V3, which the app has ignored since V2 release support was removed:
-- they were neither served, listed nor restorable. Nothing removed here can be rebuilt; see
-- "Retiring V2 data" in the infra runbook. `content_version`, which no code reads any more, is
-- dropped by the next migration.

-- Their release files go to artifact cleanup, unless a remaining release uses the same artifact.
UPDATE "artifacts" SET "state" = 'cleanup_pending'
  WHERE "kind" = 'release'
    AND "id" IN (SELECT "artifact_id" FROM "published_releases"
      WHERE "engine_version" IS NULL OR "snapshot" IS NULL)
    AND "id" NOT IN (SELECT "artifact_id" FROM "published_releases"
      WHERE "engine_version" IS NOT NULL AND "snapshot" IS NOT NULL);--> statement-breakpoint
DELETE FROM "published_releases" WHERE "engine_version" IS NULL OR "snapshot" IS NULL;--> statement-breakpoint

-- V3 releases recorded before 0010 have no size; the app has read that as 0.
UPDATE "published_releases" SET "file_count" = 0 WHERE "file_count" IS NULL;--> statement-breakpoint
UPDATE "published_releases" SET "total_bytes" = 0 WHERE "total_bytes" IS NULL;--> statement-breakpoint

ALTER TABLE "published_releases" DROP CONSTRAINT "published_releases_v3_check";--> statement-breakpoint
ALTER TABLE "published_releases" ALTER COLUMN "snapshot" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "published_releases" ALTER COLUMN "engine_version" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "published_releases" ALTER COLUMN "content_snapshot_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "published_releases" ALTER COLUMN "design_revision_v3_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "published_releases" ALTER COLUMN "manifest_hash" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "published_releases" ALTER COLUMN "file_count" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "published_releases" ALTER COLUMN "total_bytes" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "published_releases" ADD CONSTRAINT "published_releases_manifest_hash_check" CHECK ("published_releases"."manifest_hash" ~ '^[0-9a-f]{64}$');
