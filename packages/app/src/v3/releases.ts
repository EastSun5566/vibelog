import type { ReleaseRecord, ReleaseRegistry, ReleaseStore } from '@vibelog/engine';
import type { AppDatabase, PublishedReleaseRecord, ReleaseSnapshot } from '../database.js';
import type { ArtifactStore } from '../ports/artifact-store.js';

/**
 * Release files in a `release` artifact whose id is the release id (pass the artifact's id as
 * `publishSite`'s `newId`): the public host serves releases from artifacts already. The row is
 * created on the first file, so a release that fails validation leaves nothing behind.
 */
export function createArtifactReleaseStore(
  database: AppDatabase,
  artifacts: ArtifactStore,
): ReleaseStore {
  const created = new Map<string, Promise<unknown>>();
  const ensure = (blogId: string, releaseId: string) => {
    let pending = created.get(releaseId);
    if (!pending) {
      pending = database.createArtifact(blogId, 'release', releaseId);
      created.set(releaseId, pending);
      pending.catch(() => created.delete(releaseId));
    }
    return pending;
  };
  return {
    async put(blogId, releaseId, file, body) {
      await ensure(blogId, releaseId);
      await artifacts.putObject(releaseId, file.path, body, { contentType: file.contentType });
    },
    async discard(blogId, releaseId) {
      const pending = created.get(releaseId);
      created.delete(releaseId);
      if (!pending) return;
      await pending;
      await database.markArtifactCleanup(releaseId);
      await artifacts.deleteArtifact(releaseId);
    },
  };
}

const toRecord = (release: PublishedReleaseRecord): ReleaseRecord | null =>
  release.engineVersion &&
  release.contentSnapshotId &&
  release.designRevisionV3Id &&
  release.manifestHash
    ? {
        id: release.id,
        blogId: release.blogId,
        engineVersion: release.engineVersion,
        contentSnapshotId: release.contentSnapshotId,
        designRevisionId: release.designRevisionV3Id,
        manifestHash: release.manifestHash,
        files: release.fileCount ?? 0,
        totalBytes: release.totalBytes ?? 0,
        createdAt: release.createdAt,
      }
    : null;

/**
 * `published_releases` as the engine's registry. Recording marks the release artifact ready and
 * records the release in one transaction; activation is the blog-locked compare-and-swap that
 * V2 rollbacks use too, so V2 and V3 releases of one blog take turns being live.
 */
export function createPostgresReleaseRegistry(
  database: AppDatabase,
  options: { snapshot?: (release: ReleaseRecord) => ReleaseSnapshot | null } = {},
): ReleaseRegistry {
  return {
    async record(release) {
      await database.transaction(async (scoped) => {
        if (!(await scoped.markArtifactReady(release.id, release.blogId, 'release')))
          throw new Error('The release artifact is not an uploading release of this blog');
        await scoped.recordV3Release({
          id: release.id,
          blogId: release.blogId,
          artifactId: release.id,
          engineVersion: release.engineVersion,
          contentSnapshotId: release.contentSnapshotId,
          designRevisionV3Id: release.designRevisionId,
          manifestHash: release.manifestHash,
          fileCount: release.files,
          totalBytes: release.totalBytes,
          snapshot: options.snapshot?.(release) ?? null,
        });
      });
    },
    async get(blogId, releaseId) {
      const release = await database.getRelease(releaseId, blogId);
      return release ? toRecord(release) : null;
    },
    async live(blogId) {
      return (await database.getActiveRelease(blogId))?.id ?? null;
    },
    activate: (blogId, releaseId, expectedLiveId) =>
      database.activateReleaseIfLive(releaseId, blogId, expectedLiveId),
  };
}
