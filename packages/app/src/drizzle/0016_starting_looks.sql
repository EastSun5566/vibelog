-- Starting looks (ADR-037): the look a writer picks on vibelog.org/@name, kept on the blog for
-- its first draft, and the latest posts the preview page draws its cards with. Both are
-- nullable and additive: older blogs and previews keep working without them.

ALTER TABLE "blogs" ADD COLUMN "starting_look" text;--> statement-breakpoint
ALTER TABLE "profile_previews" ADD COLUMN "sample_posts" jsonb;