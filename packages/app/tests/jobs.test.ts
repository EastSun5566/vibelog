import { ContentSourceName, HackMdSourceError } from '@vibelog/engine';
import { PublishError } from '@vibelog/engine';
import { describe, expect, it, vi } from 'vitest';
import { loadWorkerConfig } from '../src/config.js';
import type { AppDatabase, BlogRecord, OperationRecord } from '../src/database.js';
import { AppOperationExecutor, RetiredOperationError, operationPublicError } from '../src/jobs.js';
import type { ArtifactStore } from '../src/ports/artifact-store.js';
import type { V3Runtime } from '../src/v3/runtime.js';

const now = '2026-01-01T00:00:00.000Z';
const blog: BlogRecord = {
  id: 'blog',
  userId: 'user',
  username: 'writer',
  hackmdUsername: 'writer',
  title: 'Writer',
  description: null,
  author: null,
  language: 'en',
  state: 'ready',
  lastError: null,
  sourceArtifactId: 'source',
  draftArtifactId: null,
  draftDesignRevisionId: null,
  contentVersion: 1,
  contentProfile: null,
  contentManifest: [],
  lastSyncedAt: now,
  createdAt: now,
  updatedAt: now,
};
const config = loadWorkerConfig({
  DATABASE_URL: 'postgresql://unused',
  OBJECT_STORE: 'filesystem',
  OBJECT_STORE_DIRECTORY: '/unused',
});
const operation = (type: OperationRecord['type'], payload: Record<string, unknown> = {}) =>
  ({
    id: `${type}-operation`,
    userId: blog.userId,
    blogId: blog.id,
    type,
    status: 'running',
    payload,
    result: null,
    errorMessage: null,
    attempts: 1,
    lockedAt: now,
    leaseExpiresAt: now,
    createdAt: now,
    updatedAt: now,
  }) as OperationRecord;

describe('operation public errors', () => {
  it.each([
    ['sync_too_large', '32 MiB'],
    ['metadata_too_large', 'metadata'],
    ['incomplete_overview', 'incomplete article list'],
  ] as const)('explains the %s sync limit without exposing external content', (code, message) => {
    const result = operationPublicError('sync', new HackMdSourceError(code, 'private source text'));
    expect(result).toContain(message);
    expect(result).not.toContain('private source text');
    expect(result).not.toContain('Sync failed');
  });

  it('names the first release check that failed, and a lost race', () => {
    const invalid = new PublishError('invalid', 'The release did not pass validation', {
      diagnostics: [
        { severity: 'warning', code: 'w', message: 'A warning' },
        { severity: 'error', code: 'release.article-missing', message: 'A post has no article' },
      ],
    });
    expect(operationPublicError('publish', invalid)).toContain('A post has no article');
    expect(operationPublicError('publish', new PublishError('conflict', 'raced'))).toContain(
      'Another release went live',
    );
    expect(operationPublicError('publish', new Error('disk on fire'))).not.toContain('disk');
  });

  it('tells the writer to retry an operation the V2 editor queued', () => {
    expect(operationPublicError('generate_design', new RetiredOperationError())).toContain(
      'earlier version of the editor',
    );
  });
});

describe('sync failures', () => {
  it.each([
    ['sync_too_large', '32 MiB'],
    ['incomplete_overview', 'incomplete article list'],
  ] as const)(
    'keeps the current content when importing fails with %s',
    async (code, publicMessage) => {
      const sync = operation('sync', { intent: 'content' });
      const completeV3SyncOperation = vi.fn();
      const markArtifactCleanup = vi.fn<AppDatabase['markArtifactCleanup']>(() =>
        Promise.resolve(),
      );
      const failOperation = vi.fn(() => Promise.resolve());
      const database = {
        claimOperation: vi.fn(() => Promise.resolve(sync)),
        getBlog: vi.fn(() => Promise.resolve(blog)),
        createArtifact: vi.fn().mockResolvedValueOnce({ id: 'pending-source' }),
        updateOperationProgress: vi.fn(),
        completeV3SyncOperation,
        markArtifactCleanup,
        failOperation,
      } as unknown as AppDatabase;
      const uploadDirectory = vi.fn();
      const importSource = vi.fn();
      const executor = new AppOperationExecutor(
        database,
        { uploadDirectory } as unknown as ArtifactStore,
        config,
        { importSource } as unknown as V3Runtime,
        {
          contentSource: () => ({
            name: ContentSourceName.HACKMD,
            getAuthor: () => Promise.resolve({ name: 'Writer', bio: '' }),
            getPosts: () => Promise.reject(new HackMdSourceError(code, 'External import failed')),
          }),
        },
      );
      await expect(executor.execute(sync.id)).rejects.toThrow(publicMessage);
      expect(markArtifactCleanup.mock.calls.map(([id]) => id)).toEqual(['pending-source']);
      expect(completeV3SyncOperation).not.toHaveBeenCalled();
      expect(uploadDirectory).not.toHaveBeenCalled();
      expect(importSource).not.toHaveBeenCalled();
      expect(failOperation).toHaveBeenCalledWith(sync, expect.stringContaining(publicMessage));
    },
  );
});
