import { and, eq, sql } from 'drizzle-orm';
import type { SourceProfile } from '@vibelog/engine';
import type { AppDatabase, SyncedPostSummary } from '../src/database.js';
import { artifacts, blogs } from '../src/schema.js';

/**
 * Leaves a blog as a sync before V3 did: a ready source artifact and the dashboard details, but no
 * content snapshot or draft design. The app builds those from the source on the first V3 action.
 */
export async function completeLegacySync(
  database: AppDatabase,
  lease: { id: string; attempts: number },
  blogId: string,
  metadata: {
    title: string;
    sourceArtifactId: string;
    contentProfile: SourceProfile;
    contentManifest?: SyncedPostSummary[];
  },
): Promise<void> {
  await database.db
    .update(artifacts)
    .set({ state: 'ready', readyAt: new Date() })
    .where(and(eq(artifacts.id, metadata.sourceArtifactId), eq(artifacts.blogId, blogId)));
  await database.db
    .update(blogs)
    .set({
      title: metadata.title,
      description: '',
      author: metadata.title,
      contentProfile: metadata.contentProfile,
      contentManifest: metadata.contentManifest ?? [],
      lastSyncedAt: new Date(),
      contentVersion: sql`${blogs.contentVersion} + 1`,
      state: 'ready',
      lastError: null,
      sourceArtifactId: metadata.sourceArtifactId,
    })
    .where(eq(blogs.id, blogId));
  await database.completeOperation(lease, {});
}

export const emptyProfile: SourceProfile = {
  postCount: 0,
  tagCount: 0,
  averageLength: 'short',
  codeUsage: 'none',
  imageUsage: 'none',
  mathUsage: 'none',
};

/** A design as V2 stored it, for rows written before V3. */
export const legacyDesign = { version: 2, description: 'A V2 design' };
