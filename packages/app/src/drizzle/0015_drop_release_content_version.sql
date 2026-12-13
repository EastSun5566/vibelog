-- Drops the V2 release column that 0014 stopped reading. Nothing reads or writes it since 0014.
-- It cannot be rebuilt; see "Retiring V2 data" in the infra runbook.

ALTER TABLE "published_releases" DROP COLUMN "content_version";
