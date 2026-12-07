import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HackMdSource, createDevBuilder, writeSourceSnapshot } from '@vibelog/core';
import type { ContentSource } from '@vibelog/core';
import {
  buildSite,
  createContentSnapshot,
  loadBundledDesign,
  readSourceArtifact,
  type Renderer,
} from '@vibelog/engine';
import type { OperationRuntimeConfig } from './config.js';
import { readNoteCache, writeNoteCache } from './hackmd-note-cache.js';
import { measure, operationPublicError } from './jobs.js';
import type { ArtifactStore } from './ports/artifact-store.js';
import type {
  OperationDispatcher,
  OperationExecutor,
  OperationResult,
} from './ports/operation-queue.js';
import {
  PreviewLeaseLostError,
  type ProfilePreviewRecord,
  type ProfilePreviewStore,
  guessLanguage,
  subdomainOrigin,
} from './profile-preview.js';

/**
 * Builds the anonymous preview for one HackMD profile. Every failure is terminal for the job:
 * the visitor sees the message, and a later visit may try again.
 */
export class ProfilePreviewExecutor implements OperationExecutor {
  constructor(
    private readonly previews: ProfilePreviewStore,
    private readonly artifacts: ArtifactStore,
    private readonly config: Pick<OperationRuntimeConfig, 'appOrigin' | 'hackmdBaseUrl'>,
    private readonly dependencies: {
      contentSource?: (username: string) => ContentSource;
      /** Renders the pages; by default each build starts and stops its own renderer. */
      renderer?: Renderer;
    } = {},
  ) {}

  async execute(previewId: string): Promise<OperationResult> {
    const lease = await this.previews.claim(previewId);
    if (!lease) return { duplicate: true };
    const sourceArtifactId = randomUUID();
    const draftArtifactId = randomUUID();
    const work = await mkdtemp(join(tmpdir(), 'vibelog-preview-'));
    try {
      const result = await this.build(lease, work, sourceArtifactId, draftArtifactId);
      const superseded = await this.previews.complete(lease, result);
      await Promise.allSettled(superseded.map((id) => this.artifacts.deleteArtifact(id)));
      return { message: 'Preview ready' };
    } catch (error) {
      await Promise.allSettled(
        [sourceArtifactId, draftArtifactId].map((id) => this.artifacts.deleteArtifact(id)),
      );
      if (error instanceof PreviewLeaseLostError) return { duplicate: true };
      console.error(
        `[preview:${lease.id}] build failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      await this.previews.fail(lease, operationPublicError('sync', error));
      return { failed: true };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  private async build(
    lease: ProfilePreviewRecord,
    work: string,
    sourceArtifactId: string,
    draftArtifactId: string,
  ) {
    const id = `preview:${lease.id}`;
    // A refresh reuses the bodies of notes that HackMD reports as unchanged since the last build.
    const source: ContentSource =
      this.dependencies.contentSource?.(lease.hackmdUsername) ??
      new HackMdSource(lease.hackmdUsername, {
        baseUrl: this.config.hackmdBaseUrl,
        cache: await readNoteCache(this.artifacts, lease.sourceArtifactId, lease.hackmdUsername),
      });
    const [{ posts }, author] = await measure(id, 'content-fetch', () =>
      Promise.all([source.getPosts(), source.getAuthor()]),
    );
    const site = {
      title: `${author.name}'s blog`,
      description: author.bio,
      language: guessLanguage(posts.map((post) => post.title)),
    };
    await writeFile(join(work, 'vibelog.config.json'), JSON.stringify({ site }), { mode: 0o600 });
    const builder = createDevBuilder({
      root: work,
      contentSource: {
        name: source.name,
        getPosts: () => Promise.resolve({ posts }),
        getAuthor: () => Promise.resolve(author),
      },
    });
    const summary = await measure(id, 'source-snapshot', async () => {
      await builder.prepare({ installDependencies: false });
      return builder.fetchContent({ excludedSlugs: [] });
    });
    await this.previews.setStage(lease, 'Building your blog');
    const sourceDirectory = join(work, 'source');
    await writeSourceSnapshot(builder.vibelogDir, sourceDirectory, summary);
    if (source instanceof HackMdSource)
      await writeNoteCache(sourceDirectory, lease.hackmdUsername, source.noteCache());
    await measure(id, 'upload-source', () =>
      this.artifacts.uploadDirectory(sourceArtifactId, sourceDirectory),
    );
    // The default V3 design: anonymous previews never run the design agent (ADR-026).
    const content = await measure(id, 'content-snapshot', async () =>
      createContentSnapshot(await readSourceArtifact(sourceDirectory)),
    );
    const siteOrigin = subdomainOrigin(this.config.appOrigin, lease.label);
    const output = join(work, 'dist');
    await measure(id, 'build', async () =>
      buildSite({
        content,
        design: await loadBundledDesign(),
        siteUrl: siteOrigin,
        outputDir: output,
        renderer: this.dependencies.renderer,
      }),
    );
    await this.previews.setStage(lease, 'Almost there');
    await measure(id, 'upload-draft', () =>
      this.artifacts.uploadDirectory(draftArtifactId, output),
    );
    return {
      sourceArtifactId,
      draftArtifactId,
      language: site.language,
      title: site.title,
      author: summary.author.name,
      contentProfile: summary.contentProfile,
    };
  }

  /** Removes previews that expired long ago, with their stored builds. */
  async cleanupExpired(): Promise<number> {
    const artifacts = await this.previews.pruneExpired();
    await Promise.allSettled(artifacts.map((id) => this.artifacts.deleteArtifact(id)));
    return artifacts.length;
  }
}

/** Runs queued previews from the PostgreSQL poll loop of a single-host deployment. */
export class DurablePreviewWorker implements OperationDispatcher {
  constructor(
    private readonly previews: ProfilePreviewStore,
    private readonly executor: OperationExecutor,
  ) {}
  async dispatch(): Promise<number> {
    const id = await this.previews.nextQueued();
    if (!id) return 0;
    await this.executor.execute(id);
    return 1;
  }
}
