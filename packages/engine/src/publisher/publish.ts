import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentSnapshot } from '../content/types.js';
import type { DesignWorkspace } from '../design/workspace.js';
import type { Renderer } from '../renderer/renderer.js';
import { createRouteManifest } from '../routes/manifest.js';
import { DiagnosticError, hasErrors, type Diagnostic } from '../shared/diagnostics.js';
import { hashJson } from '../shared/hash.js';
import { ENGINE_VERSION } from '../version.js';
import { buildSite } from './build-site.js';
import { scanRelease, validateRelease, type ReleaseFile, type ReleaseManifest } from './release.js';

/**
 * Where release files go: one immutable set of files per release, e.g. one S3 prefix. A release
 * is uploaded completely before it is recorded, and recorded before it can go live.
 */
export interface ReleaseStore {
  put(blogId: string, releaseId: string, file: ReleaseFile, body: Buffer): Promise<void>;
  /** Removes a release whose upload failed, including a partly uploaded one. */
  discard(blogId: string, releaseId: string): Promise<void>;
}

export interface ReleaseRecord {
  id: string;
  blogId: string;
  engineVersion: string;
  contentSnapshotId: string;
  designRevisionId: string;
  /** The hash of the release manifest: what was validated is what was uploaded. */
  manifestHash: string;
  files: number;
  totalBytes: number;
  createdAt: string;
}

/**
 * Which releases exist and which one is live, e.g. `published_releases` in the database.
 * Activation is a compare-and-swap, so two publishes or a publish and a rollback that race
 * cannot both win: the one that lost learns that the live release changed under it.
 */
export interface ReleaseRegistry {
  record(release: ReleaseRecord): Promise<void>;
  get(blogId: string, releaseId: string): Promise<ReleaseRecord | null>;
  /** The live release's id, or null before the first publish. */
  live(blogId: string): Promise<string | null>;
  /** Makes `releaseId` live if `expectedLiveId` is still live; false, changing nothing, if not. */
  activate(blogId: string, releaseId: string, expectedLiveId: string | null): Promise<boolean>;
}

export type PublishFailure =
  /** The release has errors; nothing was uploaded. */
  | 'invalid'
  /** Uploading (the files were discarded) or recording failed; nothing went live. */
  | 'storage'
  /** Another release went live first; this one is recorded but not live. */
  | 'conflict'
  /** Rolling back to a release that does not exist for this blog. */
  | 'not-found';

export class PublishError extends Error {
  readonly failure: PublishFailure;
  readonly diagnostics: Diagnostic[];
  /** The recorded release, for a conflict: it can still be activated later. */
  readonly releaseId: string | null;

  constructor(
    failure: PublishFailure,
    message: string,
    options: { diagnostics?: Diagnostic[]; releaseId?: string; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'PublishError';
    this.failure = failure;
    this.diagnostics = options.diagnostics ?? [];
    this.releaseId = options.releaseId ?? null;
  }
}

export interface PublishInput {
  blogId: string;
  content: ContentSnapshot;
  contentSnapshotId: string;
  design: DesignWorkspace;
  designRevisionId: string;
  siteUrl: string;
  store: ReleaseStore;
  registry: ReleaseRegistry;
  /**
   * The release that was live when the writer decided to publish. Publishing fails with a
   * conflict, instead of replacing it, if another release went live since. Omit to replace
   * whatever is live when the new release is ready.
   */
  expectedLiveId?: string | null;
  renderer?: Renderer;
  /** Where the release is built before upload; a temporary directory by default. */
  workDir?: string;
  /** Files uploaded at the same time. */
  uploadConcurrency?: number;
  now?: () => Date;
  newId?: () => string;
}

export interface PublishResult {
  release: ReleaseRecord;
  manifest: ReleaseManifest;
  /** The release that was live before; the natural rollback target. */
  previousLiveId: string | null;
  warnings: Diagnostic[];
  timings: Record<'build' | 'validate' | 'upload' | 'activate', number>;
}

/**
 * Runs `work` on every item, at most `limit` at a time. On the first failure no new item is
 * started, and the call settles only once every started item has, so the caller can clean up
 * knowing nothing is still writing.
 */
async function eachLimit<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed = false;
  const results = await Promise.allSettled(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
      while (!failed && next < items.length) {
        const item = items[next] as T;
        next += 1;
        try {
          await work(item);
        } catch (cause) {
          failed = true;
          throw cause;
        }
      }
    }),
  );
  const rejected = results.find((result) => result.status === 'rejected');
  if (rejected) throw rejected.reason;
}

/**
 * Builds, validates, uploads, records and activates one release. Each step runs only if the one
 * before succeeded, so a failure at any point leaves the live site exactly as it was:
 *
 * 1. build into a private directory;
 * 2. validate the whole release (errors stop here, before anything is uploaded);
 * 3. upload every file, checking each against the validated manifest as it is read;
 * 4. record the release;
 * 5. activate it with a compare-and-swap on the live release.
 */
export async function publishSite(input: PublishInput): Promise<PublishResult> {
  const now = input.now ?? (() => new Date());
  const timings = { build: 0, validate: 0, upload: 0, activate: 0 };
  const workDir = input.workDir ?? (await mkdtemp(join(tmpdir(), 'vibelog-release-')));
  const root = join(workDir, 'site');
  try {
    let started = performance.now();
    const expectedLiveId =
      input.expectedLiveId === undefined
        ? await input.registry.live(input.blogId)
        : input.expectedLiveId;
    let built;
    try {
      built = await buildSite({
        content: input.content,
        design: input.design,
        siteUrl: input.siteUrl,
        outputDir: root,
        renderer: input.renderer,
      });
    } catch (cause) {
      if (cause instanceof DiagnosticError)
        throw new PublishError('invalid', 'The site does not build', {
          diagnostics: cause.diagnostics,
          cause,
        });
      throw cause;
    }
    timings.build = performance.now() - started;

    started = performance.now();
    const scanned = await scanRelease(root);
    const diagnostics = [
      ...built.warnings,
      ...scanned.diagnostics,
      ...(await validateRelease(root, scanned.manifest, {
        content: input.content,
        routes: createRouteManifest(input.content).routes,
        designCssPath: built.designCssPath,
        search: true,
      })),
    ];
    timings.validate = performance.now() - started;
    if (hasErrors(diagnostics))
      throw new PublishError('invalid', 'The release did not pass validation', { diagnostics });
    const { manifest } = scanned;

    started = performance.now();
    const release: ReleaseRecord = {
      id: input.newId?.() ?? randomUUID(),
      blogId: input.blogId,
      engineVersion: ENGINE_VERSION,
      contentSnapshotId: input.contentSnapshotId,
      designRevisionId: input.designRevisionId,
      manifestHash: hashJson(manifest),
      files: manifest.files.length,
      totalBytes: manifest.totalBytes,
      createdAt: now().toISOString(),
    };
    try {
      await eachLimit(manifest.files, input.uploadConcurrency ?? 16, async (file) => {
        const body = await readFile(join(root, file.path));
        if (createHash('sha256').update(body).digest('hex') !== file.sha256)
          throw new Error(`${file.path} changed after it was validated`);
        await input.store.put(input.blogId, release.id, file, body);
      });
    } catch (cause) {
      let leftover: unknown = null;
      try {
        await input.store.discard(input.blogId, release.id);
      } catch (discardCause) {
        leftover = discardCause;
      }
      throw new PublishError('storage', 'The release could not be uploaded', {
        cause: leftover ? new AggregateError([cause, leftover]) : cause,
      });
    }
    try {
      await input.registry.record(release);
    } catch (cause) {
      // The files stay: recording may have succeeded even though it reported an error (a lost
      // connection after the commit), and a record whose files are gone would be a rollback
      // target that serves nothing. Unrecorded uploads are garbage, collected later.
      throw new PublishError('storage', 'The release could not be recorded', { cause });
    }
    timings.upload = performance.now() - started;

    started = performance.now();
    if (!(await input.registry.activate(input.blogId, release.id, expectedLiveId)))
      throw new PublishError('conflict', 'Another release went live while this one was built', {
        releaseId: release.id,
      });
    timings.activate = performance.now() - started;
    return {
      release,
      manifest,
      previousLiveId: expectedLiveId,
      warnings: diagnostics,
      timings,
    };
  } finally {
    if (input.workDir) await rm(root, { recursive: true, force: true });
    else await rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Makes an earlier release of the same blog live again. Nothing is rebuilt: the release's files
 * are exactly what was validated and uploaded when it was published.
 */
export async function rollbackRelease(input: {
  blogId: string;
  releaseId: string;
  registry: ReleaseRegistry;
  expectedLiveId?: string | null;
}): Promise<ReleaseRecord> {
  const release = await input.registry.get(input.blogId, input.releaseId);
  if (!release) throw new PublishError('not-found', 'This blog has no such release');
  const expected =
    input.expectedLiveId === undefined
      ? await input.registry.live(input.blogId)
      : input.expectedLiveId;
  if (!(await input.registry.activate(input.blogId, release.id, expected)))
    throw new PublishError('conflict', 'The live release changed; nothing was rolled back', {
      releaseId: release.id,
    });
  return release;
}

/** In-memory adapters, for tests and previews. */
export function createMemoryReleaseStore(): ReleaseStore & {
  files(blogId: string, releaseId: string): Map<string, Buffer> | undefined;
} {
  const releases = new Map<string, Map<string, Buffer>>();
  const key = (blogId: string, releaseId: string) => `${blogId}/${releaseId}`;
  return {
    put(blogId, releaseId, file, body) {
      const files = releases.get(key(blogId, releaseId)) ?? new Map<string, Buffer>();
      files.set(file.path, body);
      releases.set(key(blogId, releaseId), files);
      return Promise.resolve();
    },
    discard(blogId, releaseId) {
      releases.delete(key(blogId, releaseId));
      return Promise.resolve();
    },
    files: (blogId, releaseId) => releases.get(key(blogId, releaseId)),
  };
}

export function createMemoryReleaseRegistry(): ReleaseRegistry {
  const records = new Map<string, ReleaseRecord>();
  const live = new Map<string, string>();
  return {
    record(release) {
      if (records.has(release.id)) return Promise.reject(new Error('The release exists'));
      records.set(release.id, structuredClone(release));
      return Promise.resolve();
    },
    get(blogId, releaseId) {
      const release = records.get(releaseId);
      return Promise.resolve(release?.blogId === blogId ? structuredClone(release) : null);
    },
    live: (blogId) => Promise.resolve(live.get(blogId) ?? null),
    activate(blogId, releaseId, expectedLiveId) {
      if (records.get(releaseId)?.blogId !== blogId)
        return Promise.reject(new Error('This blog has no such release'));
      if ((live.get(blogId) ?? null) !== expectedLiveId) return Promise.resolve(false);
      live.set(blogId, releaseId);
      return Promise.resolve(true);
    },
  };
}
