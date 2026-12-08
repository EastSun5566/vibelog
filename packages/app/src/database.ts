import { createHash, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { BlogDesignSpecV2, ContentProfile } from '@vibelog/core';
import { DEFAULT_DESIGN_V2, contentProfileSchema, validateBlogDesignSpecV2 } from '@vibelog/core';
import { z } from 'zod';
import { parseSyncOperationPayload } from './blog-sync.js';
import type { OperationMessage } from './ports/operation-queue.js';
import { previewNameKey } from './profile-preview.js';
import * as schema from './schema.js';

export type BlogState = 'syncing' | 'ready' | 'failed' | 'deleting';
export type OperationType =
  | 'sync'
  | 'generate_design'
  | 'apply_design'
  | 'activate_design'
  | 'publish'
  | 'design_generation';
export type OperationStatus = 'queued' | 'running' | 'succeeded' | 'failed';
export type OperationProgress =
  | { kind: 'indeterminate' }
  | { kind: 'determinate'; value: number; max: number };
export type ThemeRevisionSource = 'system' | 'ai' | 'manual' | 'agent';
export type ArtifactState = 'uploading' | 'ready' | 'cleanup_pending';
export interface SyncedPostTag {
  name: string;
  slug: string;
}
export interface SyncedPostSummary {
  title: string;
  slug: string;
  description?: string;
  publishedAt: string;
  included: boolean;
  tags?: SyncedPostTag[];
  updatedAt?: string;
  contentHash?: string;
}
export interface BlogRecord {
  id: string;
  userId: string;
  username: string;
  hackmdUsername: string;
  title: string | null;
  description: string | null;
  author: string | null;
  language: string;
  state: BlogState;
  lastError: string | null;
  sourceArtifactId: string | null;
  draftArtifactId: string | null;
  draftDesignRevisionId: string | null;
  contentVersion: number;
  contentProfile: ContentProfile | null;
  contentManifest: SyncedPostSummary[] | null;
  lastSyncedAt: string | null;
  /** When the writer proved they own the HackMD account; null for older blogs. */
  hackmdVerifiedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface ArtifactRecord {
  id: string;
  blogId: string;
  kind: 'source' | 'draft' | 'release' | 'content';
  keyPrefix: string;
  state: ArtifactState;
  createdAt: string;
  readyAt: string | null;
}
export interface DesignRevisionRecord {
  id: string;
  blogId: string;
  config: BlogDesignSpecV2;
  prompt: string | null;
  description: string;
  source: ThemeRevisionSource;
  active: boolean;
  createdAt: string;
}
/** Legacy name retained only for downstream source compatibility. */
export type ThemeRevisionRecord = DesignRevisionRecord;
export interface OperationRecord {
  id: string;
  userId: string;
  blogId: string;
  type: OperationType;
  status: OperationStatus;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  errorMessage: string | null;
  attempts: number;
  lockedAt: string | null;
  leaseExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}
type OperationLease = Pick<OperationRecord, 'id' | 'attempts'>;
export class OperationLeaseLostError extends Error {
  constructor() {
    super('Operation lease is no longer owned');
    this.name = 'OperationLeaseLostError';
  }
}
export interface ReleaseSnapshot {
  site: { title: string; description: string; author: string; language: string };
  posts: SyncedPostSummary[];
}
export interface PublishedReleaseRecord {
  id: string;
  blogId: string;
  /** The V2 theme the release was built from; null for a V3 release. */
  themeRevisionId: string | null;
  contentVersion: number;
  snapshot: ReleaseSnapshot | null;
  artifactId: string;
  active: boolean;
  /** V3 only: the engine, content snapshot, design revision and validated manifest. */
  engineVersion: string | null;
  contentSnapshotId: string | null;
  designRevisionV3Id: string | null;
  manifestHash: string | null;
  fileCount: number | null;
  totalBytes: number | null;
  createdAt: string;
}
/** A blog's V3 draft: the content and design revision the next publish would release. */
export interface V3DraftRecord {
  contentSnapshotId: string | null;
  designRevisionId: string | null;
  postCount: number | null;
  design: {
    source: 'system' | 'ai' | 'manual' | 'agent';
    prompt: string | null;
    createdAt: string;
  } | null;
}
/** A V3 release as the engine's publisher records it, before it is made live. */
export interface V3ReleaseInput {
  id: string;
  blogId: string;
  artifactId: string;
  engineVersion: string;
  contentSnapshotId: string;
  designRevisionV3Id: string;
  manifestHash: string;
  fileCount: number;
  totalBytes: number;
  /** The site and posts it was built from, for the dashboard's "changed since" summary. */
  snapshot?: ReleaseSnapshot | null;
}
export interface BlogDeletionPlan {
  blogId: string;
  artifacts: ArtifactRecord[];
}
export interface OutboxRecord {
  id: string;
  operationId: string;
  message: OperationMessage;
}
export interface TransientCleanupResult {
  previewSessions: number;
  operations: number;
  aiUsage: number;
  rateLimits: number;
  agentPairings: number;
  agentGrants: number;
  agentUsage: number;
  agentRequests: number;
}
export class BlogAddressTakenError extends Error {
  constructor(readonly username: string) {
    super(`Blog address is already taken: ${username}`);
    this.name = 'BlogAddressTakenError';
  }
}
export class BlogAlreadyExistsError extends Error {
  constructor() {
    super('A blog is already connected');
    this.name = 'BlogAlreadyExistsError';
  }
}
export class BlogConnectionConflictError extends Error {
  constructor(
    readonly code:
      | 'source_locked'
      | 'state_changed'
      | 'operation_in_progress'
      | 'deletion_in_progress'
      | 'draft_not_ready'
      | 'hackmd_locked',
  ) {
    super(
      {
        draft_not_ready: 'Sync and compile the saved draft before publishing.',
        source_locked: 'The connected profile and address cannot change after a successful sync.',
        state_changed: 'The blog changed. Refresh its context before retrying.',
        operation_in_progress: 'Wait for the current operation before retrying.',
        deletion_in_progress: 'Finish deleting the blog first.',
        hackmd_locked:
          'The HackMD account cannot change. To use another one, delete this blog and claim that account at /@name/edit.',
      }[code],
    );
    this.name = 'BlogConnectionConflictError';
  }
}
export function canRecoverInitialSync(
  blog: Pick<BlogRecord, 'state' | 'contentVersion' | 'sourceArtifactId' | 'draftArtifactId'>,
): boolean {
  return (
    blog.state !== 'deleting' &&
    blog.contentVersion === 0 &&
    !blog.sourceArtifactId &&
    !blog.draftArtifactId
  );
}
export function blogStateVersion(blog: BlogRecord): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        blog.id,
        blog.sourceArtifactId,
        blog.draftArtifactId,
        blog.draftDesignRevisionId,
        blog.contentVersion,
        blog.state,
        blog.username,
        blog.hackmdUsername,
        blog.language,
        blog.updatedAt,
      ]),
    )
    .digest('base64url');
}

export const MAX_OPERATION_ATTEMPTS = 3;
const OPERATION_LEASE_SECONDS = 35 * 60;
function ownedLease(lease: OperationLease) {
  return and(
    eq(schema.operations.id, lease.id),
    eq(schema.operations.status, 'running'),
    eq(schema.operations.attempts, lease.attempts),
    gt(schema.operations.leaseExpiresAt, sql`now()`),
  );
}
export const MAX_PUBLISHED_RELEASES = 20;
const syncedPostSummarySchema = z.object({
  title: z.string().min(1),
  slug: z.string().min(1),
  description: z.string().optional(),
  publishedAt: z
    .string()
    .refine((value) => !Number.isNaN(Date.parse(value)), 'Invalid published date'),
  included: z.boolean().default(true),
  tags: z.array(z.object({ name: z.string().min(1), slug: z.string().min(1) })).default([]),
  updatedAt: z
    .string()
    .refine((value) => !Number.isNaN(Date.parse(value)), 'Invalid modified date')
    .optional(),
  contentHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/u, 'Invalid content digest')
    .optional(),
});
const contentManifestSchema = z.array(syncedPostSummarySchema);
const releaseSnapshotSchema = z.object({
  site: z.object({
    title: z.string().min(1),
    description: z.string(),
    author: z.string().min(1),
    language: z.string().default('zh-Hant'),
  }),
  posts: contentManifestSchema,
});
const iso = (value: Date | null) => value?.toISOString() ?? null;
const mapBlog = (row: typeof schema.blogs.$inferSelect): BlogRecord => ({
  ...row,
  contentProfile: row.contentProfile ? contentProfileSchema.parse(row.contentProfile) : null,
  contentManifest: row.contentManifest ? contentManifestSchema.parse(row.contentManifest) : null,
  lastSyncedAt: iso(row.lastSyncedAt),
  hackmdVerifiedAt: iso(row.hackmdVerifiedAt),
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});
const mapArtifact = (row: typeof schema.artifacts.$inferSelect): ArtifactRecord => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
  readyAt: iso(row.readyAt),
});
const mapTheme = (row: typeof schema.themeRevisions.$inferSelect): DesignRevisionRecord => ({
  ...row,
  config: validateBlogDesignSpecV2(row.config),
  createdAt: row.createdAt.toISOString(),
});
const mapOperation = (row: typeof schema.operations.$inferSelect): OperationRecord => ({
  ...row,
  payload: row.payload,
  result: row.result,
  lockedAt: iso(row.lockedAt),
  leaseExpiresAt: iso(row.leaseExpiresAt),
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});
const mapRelease = (row: typeof schema.publishedReleases.$inferSelect): PublishedReleaseRecord => ({
  ...row,
  snapshot: row.snapshot ? releaseSnapshotSchema.parse(row.snapshot) : null,
  createdAt: row.createdAt.toISOString(),
});
function newOperation(
  userId: string,
  blogId: string,
  type: OperationType,
  payload: Record<string, unknown>,
) {
  const timestamp = new Date();
  return {
    id: randomUUID(),
    userId,
    blogId,
    type,
    status: 'queued' as const,
    payload,
    result: null,
    errorMessage: null,
    attempts: 0,
    lockedAt: null,
    leaseExpiresAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}
function violates(error: unknown, constraint: string): boolean {
  const cause = error instanceof Error && error.cause ? error.cause : error;
  return Boolean(
    cause &&
    typeof cause === 'object' &&
    'code' in cause &&
    cause.code === '23505' &&
    'constraint' in cause &&
    cause.constraint === constraint,
  );
}
export class HackmdAlreadyClaimedError extends Error {
  constructor() {
    super('This HackMD account already backs another VibeLog blog');
    this.name = 'HackmdAlreadyClaimedError';
  }
}
/** Options for a blog whose writer proved they own the HackMD account. */
export interface VerifiedBlogOptions {
  /** The design the writer already saw in their /@name preview. */
  design?: { config: BlogDesignSpecV2; source: 'system' | 'ai' };
}
function hasBlogAddressConflict(error: unknown): boolean {
  const cause = error instanceof Error && error.cause ? error.cause : error;
  return Boolean(
    cause &&
    typeof cause === 'object' &&
    'code' in cause &&
    cause.code === '23505' &&
    'constraint' in cause &&
    cause.constraint === 'blogs_username_unique',
  );
}
function operationMessage(operationId: string): OperationMessage {
  return { version: 1, operationId, traceId: randomUUID(), createdAt: new Date().toISOString() };
}
async function insertOutbox(tx: NodePgDatabase<typeof schema>, operationId: string): Promise<void> {
  await tx.insert(schema.operationOutbox).values({
    id: randomUUID(),
    operationId,
    payload: operationMessage(operationId) as unknown as Record<string, unknown>,
  });
}

export class AppDatabase {
  readonly pool: Pool;
  readonly db: NodePgDatabase<typeof schema>;
  constructor(databaseUrl: string, options: { max?: number } = {}) {
    this.pool = new Pool({
      connectionString: databaseUrl,
      max: options.max ?? 10,
      application_name: 'vibelog',
    });
    this.db = drizzle(this.pool, { schema });
  }
  async close(): Promise<void> {
    await this.pool.end();
  }
  async ping(): Promise<void> {
    await this.pool.query('select 1');
  }

  /** Reuse repository operations inside one transaction; their nested transactions become savepoints. */
  async transaction<T>(work: (database: AppDatabase) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      const scoped = Object.create(this) as AppDatabase;
      Object.defineProperty(scoped, 'db', { value: tx });
      return work(scoped);
    });
  }

  /**
   * Counts one hosted AI generation against the writer's and everyone's limits for the UTC day.
   * Returns false, counting nothing, when either limit is used up.
   */
  async consumeAiGeneration(
    userId: string,
    limits: { user: number; global: number },
    at = new Date(),
  ): Promise<boolean> {
    const usageDate = at.toISOString().slice(0, 10);
    const exhausted = new Error('ai_quota_exhausted');
    try {
      await this.db.transaction(async (tx) => {
        for (const [scope, subject, limit] of [
          ['user', userId, limits.user],
          ['global', '*', limits.global],
        ] as const) {
          const [row] = await tx
            .insert(schema.aiDailyUsage)
            .values({ usageDate, scope, subject, count: 1 })
            .onConflictDoUpdate({
              target: [
                schema.aiDailyUsage.usageDate,
                schema.aiDailyUsage.scope,
                schema.aiDailyUsage.subject,
              ],
              set: { count: sql`${schema.aiDailyUsage.count} + 1` },
            })
            .returning({ count: schema.aiDailyUsage.count });
          if (!row || row.count > limit) throw exhausted;
        }
      });
      return true;
    } catch (error) {
      if (error === exhausted) return false;
      throw error;
    }
  }
  /** Gives back a generation counted by `consumeAiGeneration` that never started. */
  async refundAiGeneration(userId: string, at = new Date()): Promise<void> {
    const usageDate = at.toISOString().slice(0, 10);
    await this.db
      .update(schema.aiDailyUsage)
      .set({ count: sql`greatest(${schema.aiDailyUsage.count} - 1, 0)` })
      .where(
        and(
          eq(schema.aiDailyUsage.usageDate, usageDate),
          or(
            and(eq(schema.aiDailyUsage.scope, 'user'), eq(schema.aiDailyUsage.subject, userId)),
            and(eq(schema.aiDailyUsage.scope, 'global'), eq(schema.aiDailyUsage.subject, '*')),
          ),
        ),
      );
  }
  async consumeRateLimit(
    key: string,
    limit: number,
    windowSeconds: number,
    at = new Date(),
  ): Promise<boolean> {
    const timestamp = Math.floor(at.getTime() / 1000);
    const [row] = await this.db
      .insert(schema.rateLimit)
      .values({ id: randomUUID(), key, count: 1, lastRequest: timestamp })
      .onConflictDoUpdate({
        target: schema.rateLimit.key,
        set: {
          count: sql`case when ${schema.rateLimit.lastRequest} <= ${timestamp - windowSeconds} then 1 else ${schema.rateLimit.count} + 1 end`,
          lastRequest: sql`case when ${schema.rateLimit.lastRequest} <= ${timestamp - windowSeconds} then ${timestamp} else ${schema.rateLimit.lastRequest} end`,
        },
      })
      .returning({ count: schema.rateLimit.count });
    return Boolean(row && row.count <= limit);
  }

  async createBlog(
    userId: string,
    username: string,
    hackmdUsername: string,
    language = 'en',
    verified?: VerifiedBlogOptions,
  ): Promise<{ blog: BlogRecord; operation: OperationRecord }> {
    const id = randomUUID();
    const op = newOperation(userId, id, 'sync', { intent: 'content', excludedSlugs: [] });
    const design = verified?.design
      ? { ...verified.design, config: validateBlogDesignSpecV2(verified.design.config) }
      : { config: DEFAULT_DESIGN_V2, source: 'system' as const };
    try {
      return await this.insertBlog(
        userId,
        id,
        username,
        hackmdUsername,
        language,
        op,
        design,
        verified,
      );
    } catch (error) {
      if (violates(error, 'blogs_verified_hackmd_unique')) throw new HackmdAlreadyClaimedError();
      throw error;
    }
  }
  private insertBlog(
    userId: string,
    id: string,
    username: string,
    hackmdUsername: string,
    language: string,
    op: ReturnType<typeof newOperation>,
    design: { config: BlogDesignSpecV2; source: 'system' | 'ai' },
    verified: VerifiedBlogOptions | undefined,
  ): Promise<{ blog: BlogRecord; operation: OperationRecord }> {
    return this.db.transaction(async (tx) => {
      // Share the agent admission lock while allowing existing operations' foreign-key checks.
      await tx
        .select({ id: schema.user.id })
        .from(schema.user)
        .where(eq(schema.user.id, userId))
        .for('no key update');
      const [existing] = await tx
        .select({ id: schema.blogs.id })
        .from(schema.blogs)
        .where(eq(schema.blogs.userId, userId));
      if (existing) throw new BlogAlreadyExistsError();
      const [blog] = await tx
        .insert(schema.blogs)
        .values({
          id,
          userId,
          username,
          hackmdUsername,
          language,
          state: 'syncing',
          hackmdVerifiedAt: verified ? new Date() : null,
        })
        .onConflictDoNothing({ target: schema.blogs.username })
        .returning();
      if (!blog) throw new BlogAddressTakenError(username);
      await tx.insert(schema.themeRevisions).values({
        id: randomUUID(),
        blogId: id,
        config: design.config,
        description: design.config.description,
        source: design.source,
        active: true,
      });
      const [operation] = await tx.insert(schema.operations).values(op).returning();
      await insertOutbox(tx, operation.id);
      return { blog: mapBlog(blog), operation: mapOperation(operation) };
    });
  }
  /**
   * Records that the writer of an existing blog proved they own its HackMD account. The name is
   * stored as HackMD spells it, so the one-verified-blog index sees a single spelling per account.
   */
  async verifyBlogHackmd(userId: string, blogId: string, hackmdUsername: string): Promise<void> {
    try {
      await this.db
        .update(schema.blogs)
        .set({ hackmdUsername, hackmdVerifiedAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(schema.blogs.id, blogId),
            eq(schema.blogs.userId, userId),
            isNull(schema.blogs.hackmdVerifiedAt),
          ),
        );
    } catch (error) {
      if (violates(error, 'blogs_verified_hackmd_unique')) throw new HackmdAlreadyClaimedError();
      throw error;
    }
  }
  /** The blog whose writer proved they own this HackMD account, if any. */
  async getVerifiedBlogByHackmd(hackmdUsername: string): Promise<BlogRecord | null> {
    const [row] = await this.db
      .select()
      .from(schema.blogs)
      .where(
        and(
          sql`lower(${schema.blogs.hackmdUsername}) = lower(${hackmdUsername})`,
          sql`${schema.blogs.hackmdVerifiedAt} is not null`,
        ),
      );
    return row ? mapBlog(row) : null;
  }
  /**
   * The public handle of the blog a HackMD account's owner has verified and published, if any.
   * Only that writer's own live blog counts: an unverified or unpublished blog does not.
   */
  async getPublishedHandleByHackmd(hackmdUsername: string): Promise<string | null> {
    const [row] = await this.db
      .select({ username: schema.blogs.username })
      .from(schema.blogs)
      .innerJoin(
        schema.publishedReleases,
        and(
          eq(schema.publishedReleases.blogId, schema.blogs.id),
          eq(schema.publishedReleases.active, true),
        ),
      )
      .where(
        and(
          sql`lower(${schema.blogs.hackmdUsername}) = lower(${hackmdUsername})`,
          sql`${schema.blogs.hackmdVerifiedAt} is not null`,
          ne(schema.blogs.state, 'deleting'),
        ),
      );
    return row?.username ?? null;
  }
  async getBlogForUser(userId: string): Promise<BlogRecord | null> {
    const [row] = await this.db.select().from(schema.blogs).where(eq(schema.blogs.userId, userId));
    return row ? mapBlog(row) : null;
  }
  async getBlog(id: string): Promise<BlogRecord | null> {
    const [row] = await this.db.select().from(schema.blogs).where(eq(schema.blogs.id, id));
    return row ? mapBlog(row) : null;
  }
  async getBlogByUsername(username: string): Promise<BlogRecord | null> {
    const [row] = await this.db
      .select()
      .from(schema.blogs)
      .where(eq(schema.blogs.username, username));
    return row ? mapBlog(row) : null;
  }
  async retryInitialSync(
    userId: string,
    input: { username: string; hackmdUsername: string; language: string; stateVersion?: string },
  ): Promise<OperationRecord> {
    return this.db.transaction(async (tx) => {
      await tx
        .select({ id: schema.user.id })
        .from(schema.user)
        .where(eq(schema.user.id, userId))
        .for('no key update');
      const [row] = await tx
        .select()
        .from(schema.blogs)
        .where(eq(schema.blogs.userId, userId))
        .for('update');
      const blog = row ? mapBlog(row) : null;
      if (!blog) throw new Error('Blog not found');
      if (blog.state === 'deleting') throw new BlogConnectionConflictError('deletion_in_progress');
      const [release] = await tx
        .select({ id: schema.publishedReleases.id })
        .from(schema.publishedReleases)
        .where(eq(schema.publishedReleases.blogId, blog.id))
        .limit(1);
      if (!canRecoverInitialSync(blog) || release)
        throw new BlogConnectionConflictError('source_locked');
      const [active] = await tx
        .select({ id: schema.operations.id })
        .from(schema.operations)
        .where(
          and(
            eq(schema.operations.blogId, blog.id),
            inArray(schema.operations.status, ['queued', 'running']),
          ),
        );
      if (active) throw new BlogConnectionConflictError('operation_in_progress');
      // Only a proven owner may attach a HackMD account, so a retry keeps the account it has.
      if (previewNameKey(input.hackmdUsername) !== previewNameKey(blog.hackmdUsername))
        throw new BlogConnectionConflictError('hackmd_locked');
      // The account is already fixed above, so only the address and language can change.
      const changed = input.username !== blog.username || input.language !== blog.language;
      if (
        (changed || input.stateVersion !== undefined) &&
        input.stateVersion !== blogStateVersion(blog)
      )
        throw new BlogConnectionConflictError('state_changed');
      const op = newOperation(userId, blog.id, 'sync', { intent: 'content', excludedSlugs: [] });
      try {
        await tx
          .update(schema.blogs)
          .set({
            username: input.username,
            language: input.language,
            state: 'syncing',
            lastError: null,
            updatedAt: new Date(),
          })
          .where(eq(schema.blogs.id, blog.id));
      } catch (error) {
        if (hasBlogAddressConflict(error)) throw new BlogAddressTakenError(input.username);
        throw error;
      }
      const [operation] = await tx.insert(schema.operations).values(op).returning();
      await insertOutbox(tx, operation.id);
      return mapOperation(operation);
    });
  }
  async createArtifact(
    blogId: string,
    kind: 'source' | 'draft' | 'release' | 'content',
    id: string = randomUUID(),
  ): Promise<ArtifactRecord> {
    const [row] = await this.db
      .insert(schema.artifacts)
      .values({ id, blogId, kind, keyPrefix: `artifacts/${id}/`, state: 'uploading' })
      .returning();
    return mapArtifact(row);
  }
  async getArtifact(id: string): Promise<ArtifactRecord | null> {
    const [row] = await this.db.select().from(schema.artifacts).where(eq(schema.artifacts.id, id));
    return row ? mapArtifact(row) : null;
  }
  /** Marks an uploaded artifact of this blog ready; false if it is not uploading any more. */
  async markArtifactReady(
    id: string,
    blogId: string,
    kind: 'source' | 'draft' | 'release' | 'content',
  ): Promise<boolean> {
    const rows = await this.db
      .update(schema.artifacts)
      .set({ state: 'ready', readyAt: new Date() })
      .where(
        and(
          eq(schema.artifacts.id, id),
          eq(schema.artifacts.blogId, blogId),
          eq(schema.artifacts.kind, kind),
          eq(schema.artifacts.state, 'uploading'),
        ),
      )
      .returning({ id: schema.artifacts.id });
    return rows.length === 1;
  }
  async markArtifactCleanup(id: string): Promise<void> {
    await this.db
      .update(schema.artifacts)
      .set({ state: 'cleanup_pending' })
      .where(and(eq(schema.artifacts.id, id), eq(schema.artifacts.state, 'uploading')));
  }
  async completeSyncOperation(
    lease: OperationLease,
    metadata: {
      title: string;
      description: string;
      author: string;
      language?: string;
      sourceArtifactId: string;
      draftArtifactId: string;
      designRevisionId: string;
      contentProfile: ContentProfile;
      contentManifest?: SyncedPostSummary[];
      lastSyncedAt?: string;
    },
    result: Record<string, unknown>,
  ): Promise<void> {
    const syncedAt = metadata.lastSyncedAt ? new Date(metadata.lastSyncedAt) : new Date();
    const manifest = contentManifestSchema
      .parse(metadata.contentManifest ?? [])
      .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt) || a.slug.localeCompare(b.slug));
    const profile = contentProfileSchema.parse(metadata.contentProfile);
    await this.db.transaction(async (tx) => {
      const [operation] = await tx
        .select()
        .from(schema.operations)
        .where(and(ownedLease(lease), eq(schema.operations.type, 'sync')))
        .for('update');
      if (!operation) throw new OperationLeaseLostError();
      const ready = await tx
        .update(schema.artifacts)
        .set({ state: 'ready', readyAt: new Date() })
        .where(
          and(
            inArray(schema.artifacts.id, [metadata.sourceArtifactId, metadata.draftArtifactId]),
            eq(schema.artifacts.blogId, operation.blogId),
            eq(schema.artifacts.state, 'uploading'),
          ),
        )
        .returning({ id: schema.artifacts.id });
      if (ready.length !== 2) throw new Error('Uploading source or draft artifact not found');
      const [blog] = await tx
        .select({
          sourceArtifactId: schema.blogs.sourceArtifactId,
          draftArtifactId: schema.blogs.draftArtifactId,
        })
        .from(schema.blogs)
        .where(eq(schema.blogs.id, operation.blogId));
      await tx
        .update(schema.blogs)
        .set({
          title: metadata.title,
          description: metadata.description,
          author: metadata.author,
          language: metadata.language,
          contentProfile: profile,
          contentManifest: manifest,
          lastSyncedAt: syncedAt,
          contentVersion: sql`${schema.blogs.contentVersion} + 1`,
          state: 'ready',
          lastError: null,
          sourceArtifactId: metadata.sourceArtifactId,
          draftArtifactId: metadata.draftArtifactId,
          draftDesignRevisionId: metadata.designRevisionId,
          updatedAt: syncedAt,
        })
        .where(
          and(eq(schema.blogs.id, operation.blogId), eq(schema.blogs.userId, operation.userId)),
        );
      const expired = [blog?.sourceArtifactId, blog?.draftArtifactId].filter((id): id is string =>
        Boolean(id),
      );
      if (expired.length)
        await tx
          .update(schema.artifacts)
          .set({ state: 'cleanup_pending' })
          .where(inArray(schema.artifacts.id, expired));
      await tx
        .update(schema.operations)
        .set({
          status: 'succeeded',
          result,
          errorMessage: null,
          leaseExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.operations.id, lease.id));
    });
  }

  async listDesignRevisions(blogId: string): Promise<DesignRevisionRecord[]> {
    return (
      await this.db
        .select()
        .from(schema.themeRevisions)
        .where(eq(schema.themeRevisions.blogId, blogId))
        .orderBy(desc(schema.themeRevisions.createdAt))
    ).map(mapTheme);
  }
  async getActiveDesign(blogId: string): Promise<DesignRevisionRecord | null> {
    const [row] = await this.db
      .select()
      .from(schema.themeRevisions)
      .where(and(eq(schema.themeRevisions.blogId, blogId), eq(schema.themeRevisions.active, true)));
    return row ? mapTheme(row) : null;
  }

  async createOperation(
    userId: string,
    blogId: string,
    type: OperationType,
    payload: Record<string, unknown>,
  ): Promise<OperationRecord> {
    const op = newOperation(userId, blogId, type, payload);
    return this.db.transaction(async (tx) => {
      const [row] = await tx.insert(schema.operations).values(op).returning();
      await insertOutbox(tx, row.id);
      return mapOperation(row);
    });
  }
  async createSyncOperation(
    userId: string,
    blogId: string,
    payload: Record<string, unknown>,
  ): Promise<OperationRecord> {
    const blog = await this.getBlog(blogId);
    if (!blog || blog.userId !== userId) throw new Error('Blog not found');
    const parsed = parseSyncOperationPayload(payload);
    const currentExcluded =
      blog.contentManifest?.filter((post) => !post.included).map((post) => post.slug) ?? [];
    const excludedSlugs = [...new Set(parsed.excludedSlugs ?? currentExcluded)].sort();
    if (
      parsed.intent === 'identity' &&
      parsed.site?.title === blog.title &&
      parsed.site.description === (blog.description ?? '') &&
      parsed.site.language === blog.language
    )
      throw new Error('Nothing to update');
    if (parsed.intent === 'selection') {
      if (!blog.contentManifest?.length) throw new Error('Article selection unavailable');
      const known = new Set(blog.contentManifest.map((post) => post.slug));
      if (excludedSlugs.some((slug) => !known.has(slug)))
        throw new Error('Unknown article selection');
      if (excludedSlugs.length === blog.contentManifest.length)
        throw new Error('No articles selected');
      const old = [...currentExcluded].sort();
      if (
        old.length === excludedSlugs.length &&
        old.every((slug, index) => slug === excludedSlugs[index])
      )
        throw new Error('Nothing to update article selection');
    }
    return this.createOperation(userId, blogId, 'sync', {
      ...parsed,
      excludedSlugs,
      previewPath: typeof payload.previewPath === 'string' ? payload.previewPath : '/',
    });
  }
  async getOperation(id: string, userId?: string): Promise<OperationRecord | null> {
    const where = userId
      ? and(eq(schema.operations.id, id), eq(schema.operations.userId, userId))
      : eq(schema.operations.id, id);
    const [row] = await this.db.select().from(schema.operations).where(where);
    return row ? mapOperation(row) : null;
  }
  async getActiveOperation(blogId: string, userId: string): Promise<OperationRecord | null> {
    const [row] = await this.db
      .select()
      .from(schema.operations)
      .where(
        and(
          eq(schema.operations.blogId, blogId),
          eq(schema.operations.userId, userId),
          inArray(schema.operations.status, ['queued', 'running']),
        ),
      );
    return row ? mapOperation(row) : null;
  }
  async claimOperation(
    id: string,
    leaseSeconds = OPERATION_LEASE_SECONDS,
  ): Promise<OperationRecord | null> {
    const now = new Date();
    const lease = new Date(now.getTime() + leaseSeconds * 1000);
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(schema.operations)
        .set({
          status: 'running',
          attempts: sql`${schema.operations.attempts} + 1`,
          lockedAt: now,
          leaseExpiresAt: lease,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.operations.id, id),
            lt(schema.operations.attempts, MAX_OPERATION_ATTEMPTS),
            or(
              eq(schema.operations.status, 'queued'),
              and(
                eq(schema.operations.status, 'running'),
                lt(schema.operations.leaseExpiresAt, now),
              ),
            ),
          ),
        )
        .returning();
      if (row) return mapOperation(row);
      const exhaustedMessage = 'Operation stopped after repeated worker interruptions.';
      const [exhausted] = await tx
        .update(schema.operations)
        .set({
          status: 'failed',
          errorMessage: exhaustedMessage,
          leaseExpiresAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.operations.id, id),
            eq(schema.operations.status, 'running'),
            sql`${schema.operations.attempts} >= ${MAX_OPERATION_ATTEMPTS}`,
            lt(schema.operations.leaseExpiresAt, now),
          ),
        )
        .returning();
      if (exhausted?.type === 'sync') {
        const [blog] = await tx
          .select({ sourceArtifactId: schema.blogs.sourceArtifactId })
          .from(schema.blogs)
          .where(eq(schema.blogs.id, exhausted.blogId));
        await tx
          .update(schema.blogs)
          .set({
            state: blog?.sourceArtifactId ? 'ready' : 'failed',
            lastError: exhaustedMessage,
            updatedAt: now,
          })
          .where(eq(schema.blogs.id, exhausted.blogId));
      }
      return null;
    });
  }
  async updateOperationProgress(
    lease: OperationLease,
    progress: OperationProgress,
    message: string,
  ): Promise<void> {
    const [row] = await this.db
      .update(schema.operations)
      .set({ result: { progress, progressMessage: message }, updatedAt: new Date() })
      .where(ownedLease(lease))
      .returning({ id: schema.operations.id });
    if (!row) throw new OperationLeaseLostError();
  }
  async failOperation(lease: OperationLease, message: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [operation] = await tx
        .select()
        .from(schema.operations)
        .where(ownedLease(lease))
        .for('update');
      if (!operation) throw new OperationLeaseLostError();
      await tx
        .update(schema.operations)
        .set({
          status: 'failed',
          errorMessage: message,
          leaseExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.operations.id, lease.id));
      if (operation.type === 'sync') {
        const [blog] = await tx
          .select({ sourceArtifactId: schema.blogs.sourceArtifactId })
          .from(schema.blogs)
          .where(eq(schema.blogs.id, operation.blogId));
        await tx
          .update(schema.blogs)
          .set({
            state: blog?.sourceArtifactId ? 'ready' : 'failed',
            lastError: message,
            updatedAt: new Date(),
          })
          .where(eq(schema.blogs.id, operation.blogId));
      }
    });
  }
  /** Reopen stranded deliveries, with a fresh message identity to bypass queue deduplication. */
  async recoverExpiredOperations(limit = 100): Promise<number> {
    const now = new Date();
    const queuedBefore = new Date(now.getTime() - OPERATION_LEASE_SECONDS * 1000);
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select({ operation: schema.operations, outbox: schema.operationOutbox })
        .from(schema.operations)
        .innerJoin(
          schema.operationOutbox,
          eq(schema.operationOutbox.operationId, schema.operations.id),
        )
        .where(
          or(
            and(eq(schema.operations.status, 'running'), lt(schema.operations.leaseExpiresAt, now)),
            and(
              eq(schema.operations.status, 'queued'),
              lt(schema.operations.updatedAt, queuedBefore),
            ),
          ),
        )
        .limit(limit)
        .for('update', { skipLocked: true });
      for (const { operation, outbox } of rows) {
        if (operation.attempts >= MAX_OPERATION_ATTEMPTS) {
          const message = 'Operation stopped after repeated worker interruptions.';
          await tx
            .update(schema.operations)
            .set({ status: 'failed', errorMessage: message, leaseExpiresAt: null, updatedAt: now })
            .where(eq(schema.operations.id, operation.id));
          if (operation.type === 'sync') {
            const [blog] = await tx
              .select({ sourceArtifactId: schema.blogs.sourceArtifactId })
              .from(schema.blogs)
              .where(eq(schema.blogs.id, operation.blogId));
            await tx
              .update(schema.blogs)
              .set({
                state: blog?.sourceArtifactId ? 'ready' : 'failed',
                lastError: message,
                updatedAt: now,
              })
              .where(eq(schema.blogs.id, operation.blogId));
          }
          await tx
            .update(schema.operationOutbox)
            .set({ dispatchedAt: now })
            .where(eq(schema.operationOutbox.id, outbox.id));
        } else {
          await tx
            .update(schema.operations)
            .set({ status: 'queued', lockedAt: null, leaseExpiresAt: null, updatedAt: now })
            .where(eq(schema.operations.id, operation.id));
          await tx
            .update(schema.operationOutbox)
            .set({ dispatchedAt: null, payload: { ...operationMessage(operation.id) } })
            .where(eq(schema.operationOutbox.id, outbox.id));
        }
      }
      return rows.length;
    });
  }
  async listPendingOutbox(limit = 100): Promise<OutboxRecord[]> {
    const rows = await this.db
      .select()
      .from(schema.operationOutbox)
      .where(isNull(schema.operationOutbox.dispatchedAt))
      .orderBy(asc(schema.operationOutbox.createdAt))
      .limit(limit);
    return rows.map((row) => ({
      id: row.id,
      operationId: row.operationId,
      message: row.payload as unknown as OperationMessage,
    }));
  }
  async markOutboxDispatched(id: string, traceId: string): Promise<void> {
    await this.db
      .update(schema.operationOutbox)
      .set({ dispatchedAt: new Date(), attempts: sql`${schema.operationOutbox.attempts} + 1` })
      .where(
        and(
          eq(schema.operationOutbox.id, id),
          sql`${schema.operationOutbox.payload}->>'traceId' = ${traceId}`,
        ),
      );
  }
  async noteOutboxAttempt(id: string): Promise<void> {
    await this.db
      .update(schema.operationOutbox)
      .set({ attempts: sql`${schema.operationOutbox.attempts} + 1` })
      .where(eq(schema.operationOutbox.id, id));
  }

  /**
   * Finishes a V3 sync: the blog's details and post list for the dashboard, the new source
   * artifact, and the content snapshot the draft and the next publish use, in one transaction.
   */
  async completeV3SyncOperation(
    lease: OperationLease,
    metadata: {
      title: string;
      description: string;
      author: string;
      language: string;
      sourceArtifactId: string;
      contentSnapshotId: string;
      contentProfile: ContentProfile;
      contentManifest: SyncedPostSummary[];
    },
    result: Record<string, unknown>,
  ): Promise<void> {
    const manifest = contentManifestSchema
      .parse(metadata.contentManifest)
      .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt) || a.slug.localeCompare(b.slug));
    const profile = contentProfileSchema.parse(metadata.contentProfile);
    await this.db.transaction(async (tx) => {
      const [operation] = await tx
        .select()
        .from(schema.operations)
        .where(and(ownedLease(lease), eq(schema.operations.type, 'sync')))
        .for('update');
      if (!operation) throw new OperationLeaseLostError();
      const ready = await tx
        .update(schema.artifacts)
        .set({ state: 'ready', readyAt: new Date() })
        .where(
          and(
            eq(schema.artifacts.id, metadata.sourceArtifactId),
            eq(schema.artifacts.blogId, operation.blogId),
            eq(schema.artifacts.state, 'uploading'),
          ),
        )
        .returning({ id: schema.artifacts.id });
      if (ready.length !== 1) throw new Error('Uploading source artifact not found');
      const [blog] = await tx
        .select({ sourceArtifactId: schema.blogs.sourceArtifactId })
        .from(schema.blogs)
        .where(eq(schema.blogs.id, operation.blogId));
      const now = new Date();
      await tx
        .update(schema.blogs)
        .set({
          title: metadata.title,
          description: metadata.description,
          author: metadata.author,
          language: metadata.language,
          contentProfile: profile,
          contentManifest: manifest,
          lastSyncedAt: now,
          contentVersion: sql`${schema.blogs.contentVersion} + 1`,
          state: 'ready',
          lastError: null,
          sourceArtifactId: metadata.sourceArtifactId,
          updatedAt: now,
        })
        .where(
          and(eq(schema.blogs.id, operation.blogId), eq(schema.blogs.userId, operation.userId)),
        );
      await tx
        .insert(schema.blogV3State)
        .values({
          blogId: operation.blogId,
          contentSnapshotId: metadata.contentSnapshotId,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: schema.blogV3State.blogId,
          set: { contentSnapshotId: metadata.contentSnapshotId, updatedAt: now },
        });
      if (blog?.sourceArtifactId && blog.sourceArtifactId !== metadata.sourceArtifactId)
        await tx
          .update(schema.artifacts)
          .set({ state: 'cleanup_pending' })
          .where(eq(schema.artifacts.id, blog.sourceArtifactId));
      await tx
        .update(schema.operations)
        .set({
          status: 'succeeded',
          result,
          errorMessage: null,
          leaseExpiresAt: null,
          updatedAt: now,
        })
        .where(eq(schema.operations.id, lease.id));
    });
  }
  /** Marks a claimed operation succeeded; its work was recorded elsewhere (a release, a run). */
  async completeOperation(lease: OperationLease, result: Record<string, unknown>): Promise<void> {
    const [row] = await this.db
      .update(schema.operations)
      .set({
        status: 'succeeded',
        result,
        errorMessage: null,
        leaseExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(ownedLease(lease))
      .returning({ id: schema.operations.id });
    if (!row) throw new OperationLeaseLostError();
  }
  /**
   * Queues a V3 publish of the blog's current content and draft design. `expectedLiveId` is the
   * release the writer saw live: if another goes live first, the publish fails instead of
   * replacing it. Returns null when that exact content and design are already live.
   */
  async createV3PublishOperation(
    userId: string,
    blogId: string,
    input: { expectedLiveId: string | null; previewPath?: string },
  ): Promise<OperationRecord | null> {
    return this.transaction(async (db) => {
      const [blog] = await db.db
        .select()
        .from(schema.blogs)
        .where(and(eq(schema.blogs.id, blogId), eq(schema.blogs.userId, userId)))
        .for('update');
      if (!blog) throw new Error('Blog not found');
      if (blog.state === 'deleting') throw new BlogConnectionConflictError('deletion_in_progress');
      if (await db.getActiveOperation(blogId, userId))
        throw new BlogConnectionConflictError('operation_in_progress');
      const [state] = await db.db
        .select()
        .from(schema.blogV3State)
        .where(eq(schema.blogV3State.blogId, blogId));
      if (!state?.contentSnapshotId || !state.draftDesignRevisionId)
        throw new BlogConnectionConflictError('draft_not_ready');
      const live = await db.getActiveRelease(blogId);
      if ((live?.id ?? null) !== input.expectedLiveId)
        throw new BlogConnectionConflictError('state_changed');
      if (
        live?.contentSnapshotId === state.contentSnapshotId &&
        live.designRevisionV3Id === state.draftDesignRevisionId
      )
        return null;
      return db.createOperation(userId, blogId, 'publish', {
        engine: 'v3',
        contentSnapshotId: state.contentSnapshotId,
        designRevisionId: state.draftDesignRevisionId,
        expectedLiveId: input.expectedLiveId,
        previewPath: input.previewPath ?? '/',
      });
    });
  }
  /** What the next V3 publish would release: the current content and the draft design. */
  async getV3Draft(blogId: string): Promise<V3DraftRecord | null> {
    const [row] = await this.db
      .select({
        contentSnapshotId: schema.blogV3State.contentSnapshotId,
        designRevisionId: schema.blogV3State.draftDesignRevisionId,
        postCount: schema.contentSnapshots.postCount,
        designSource: schema.designRevisionsV3.source,
        designPrompt: schema.designRevisionsV3.prompt,
        designCreatedAt: schema.designRevisionsV3.createdAt,
      })
      .from(schema.blogV3State)
      .leftJoin(
        schema.contentSnapshots,
        eq(schema.contentSnapshots.id, schema.blogV3State.contentSnapshotId),
      )
      .leftJoin(
        schema.designRevisionsV3,
        eq(schema.designRevisionsV3.id, schema.blogV3State.draftDesignRevisionId),
      )
      .where(eq(schema.blogV3State.blogId, blogId));
    if (!row) return null;
    return {
      contentSnapshotId: row.contentSnapshotId,
      designRevisionId: row.designRevisionId,
      postCount: row.postCount,
      design:
        row.designSource && row.designCreatedAt
          ? {
              source: row.designSource,
              prompt: row.designPrompt,
              createdAt: row.designCreatedAt.toISOString(),
            }
          : null,
    };
  }
  /** Queues the worker's run of a V3 generation; fails while the blog has other work queued. */
  async createGenerationOperation(
    userId: string,
    blogId: string,
    generationId: string,
  ): Promise<OperationRecord> {
    return this.transaction(async (db) => {
      const [blog] = await db.db
        .select({ state: schema.blogs.state })
        .from(schema.blogs)
        .where(and(eq(schema.blogs.id, blogId), eq(schema.blogs.userId, userId)))
        .for('update');
      if (!blog) throw new Error('Blog not found');
      if (blog.state === 'deleting') throw new BlogConnectionConflictError('deletion_in_progress');
      if (await db.getActiveOperation(blogId, userId))
        throw new BlogConnectionConflictError('operation_in_progress');
      return db.createOperation(userId, blogId, 'design_generation', { generationId });
    });
  }
  async getActiveRelease(blogId: string): Promise<PublishedReleaseRecord | null> {
    const [row] = await this.db
      .select()
      .from(schema.publishedReleases)
      .where(
        and(eq(schema.publishedReleases.blogId, blogId), eq(schema.publishedReleases.active, true)),
      );
    return row ? mapRelease(row) : null;
  }
  async listReleases(blogId: string): Promise<PublishedReleaseRecord[]> {
    return (
      await this.db
        .select()
        .from(schema.publishedReleases)
        .where(eq(schema.publishedReleases.blogId, blogId))
        .orderBy(desc(schema.publishedReleases.createdAt))
    ).map(mapRelease);
  }
  async getRelease(id: string, blogId: string): Promise<PublishedReleaseRecord | null> {
    const [row] = await this.db
      .select()
      .from(schema.publishedReleases)
      .where(and(eq(schema.publishedReleases.id, id), eq(schema.publishedReleases.blogId, blogId)));
    return row ? mapRelease(row) : null;
  }
  /**
   * Records an uploaded V3 release, not live. Its artifact must be ready and belong to the blog,
   * as must its content snapshot and design revision (the foreign keys check those).
   */
  async recordV3Release(input: V3ReleaseInput): Promise<PublishedReleaseRecord> {
    return this.db.transaction(async (tx) => {
      const [artifact] = await tx
        .select({ id: schema.artifacts.id })
        .from(schema.artifacts)
        .where(
          and(
            eq(schema.artifacts.id, input.artifactId),
            eq(schema.artifacts.blogId, input.blogId),
            eq(schema.artifacts.kind, 'release'),
            eq(schema.artifacts.state, 'ready'),
          ),
        );
      if (!artifact) throw new Error('The release artifact is not a ready release of this blog');
      const [release] = await tx
        .insert(schema.publishedReleases)
        .values({
          ...input,
          snapshot: (input.snapshot ?? null) as Record<string, unknown> | null,
          active: false,
        })
        .returning();
      if (!release) throw new Error('The release was not recorded');
      return mapRelease(release);
    });
  }
  /**
   * Makes a release live only if `expectedActiveId` is still the live release (null: none is),
   * as one compare-and-swap. The blog row is locked first, so concurrent activations of one blog
   * run one after another and the second sees what the first did. Returns false, changing
   * nothing, when the live release is not the expected one.
   */
  async activateReleaseIfLive(
    id: string,
    blogId: string,
    expectedActiveId: string | null,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [blog] = await tx
        .select({ id: schema.blogs.id })
        .from(schema.blogs)
        .where(eq(schema.blogs.id, blogId))
        .for('update');
      if (!blog) throw new Error('Blog not found');
      const [release] = await tx
        .select({ id: schema.publishedReleases.id })
        .from(schema.publishedReleases)
        .where(
          and(eq(schema.publishedReleases.id, id), eq(schema.publishedReleases.blogId, blogId)),
        );
      if (!release) throw new Error('Release not found');
      const [active] = await tx
        .select({ id: schema.publishedReleases.id })
        .from(schema.publishedReleases)
        .where(
          and(
            eq(schema.publishedReleases.blogId, blogId),
            eq(schema.publishedReleases.active, true),
          ),
        );
      if ((active?.id ?? null) !== expectedActiveId) return false;
      if (active?.id === id) return true;
      await tx
        .update(schema.publishedReleases)
        .set({ active: false })
        .where(eq(schema.publishedReleases.blogId, blogId));
      await tx
        .update(schema.publishedReleases)
        .set({ active: true })
        .where(eq(schema.publishedReleases.id, id));
      return true;
    });
  }
  /**
   * Restores a release the blog already has, only if `expectedActiveId` is still the live release
   * (null: none is): the same compare-and-swap as publishing, so a page opened before a newer
   * publish cannot silently put an older release back. Refused while an operation is queued or
   * running.
   */
  async activateExistingRelease(
    id: string,
    blogId: string,
    expectedActiveId: string | null,
  ): Promise<PublishedReleaseRecord> {
    return this.db.transaction(async (tx) => {
      const [blog] = await tx
        .select({ id: schema.blogs.id })
        .from(schema.blogs)
        .where(eq(schema.blogs.id, blogId))
        .for('update');
      if (!blog) throw new Error('Blog not found');
      const [release] = await tx
        .select()
        .from(schema.publishedReleases)
        .where(
          and(eq(schema.publishedReleases.id, id), eq(schema.publishedReleases.blogId, blogId)),
        );
      if (!release) throw new Error('Release not found');
      const [live] = await tx
        .select({ id: schema.publishedReleases.id })
        .from(schema.publishedReleases)
        .where(
          and(
            eq(schema.publishedReleases.blogId, blogId),
            eq(schema.publishedReleases.active, true),
          ),
        );
      if ((live?.id ?? null) !== expectedActiveId || release.active)
        throw new BlogConnectionConflictError('state_changed');
      const [active] = await tx
        .select({ id: schema.operations.id })
        .from(schema.operations)
        .where(
          and(
            eq(schema.operations.blogId, blogId),
            inArray(schema.operations.status, ['queued', 'running']),
          ),
        );
      if (active) throw new BlogConnectionConflictError('operation_in_progress');
      await tx
        .update(schema.publishedReleases)
        .set({ active: false })
        .where(eq(schema.publishedReleases.blogId, blogId));
      await tx
        .update(schema.publishedReleases)
        .set({ active: true })
        .where(eq(schema.publishedReleases.id, id));
      return mapRelease({ ...release, active: true });
    });
  }
  async prunePublishedReleases(blogId?: string): Promise<string[]> {
    const blogIds = blogId
      ? [blogId]
      : (
          await this.db
            .selectDistinct({ blogId: schema.publishedReleases.blogId })
            .from(schema.publishedReleases)
        ).map((row) => row.blogId);
    const removed: string[] = [];
    await this.db.transaction(async (tx) => {
      for (const id of blogIds) {
        const releases = await tx
          .select({
            id: schema.publishedReleases.id,
            artifactId: schema.publishedReleases.artifactId,
            active: schema.publishedReleases.active,
          })
          .from(schema.publishedReleases)
          .where(eq(schema.publishedReleases.blogId, id))
          .orderBy(desc(schema.publishedReleases.createdAt));
        const kept = new Set(
          releases.filter((release) => release.active).map((release) => release.id),
        );
        for (const release of releases)
          if (!release.active && kept.size < MAX_PUBLISHED_RELEASES) kept.add(release.id);
        const expired = releases.filter((release) => !kept.has(release.id));
        if (!expired.length) continue;
        await tx.delete(schema.publishedReleases).where(
          inArray(
            schema.publishedReleases.id,
            expired.map((release) => release.id),
          ),
        );
        await tx
          .update(schema.artifacts)
          .set({ state: 'cleanup_pending' })
          .where(
            inArray(
              schema.artifacts.id,
              expired.map((release) => release.artifactId),
            ),
          );
        removed.push(...expired.map((release) => release.artifactId));
      }
    });
    return removed;
  }
  async listCleanupArtifacts(limit = 100): Promise<ArtifactRecord[]> {
    return (
      await this.db
        .select()
        .from(schema.artifacts)
        .where(eq(schema.artifacts.state, 'cleanup_pending'))
        .limit(limit)
    ).map(mapArtifact);
  }
  async deleteArtifactRecord(id: string): Promise<void> {
    await this.db
      .delete(schema.artifacts)
      .where(and(eq(schema.artifacts.id, id), eq(schema.artifacts.state, 'cleanup_pending')));
  }

  /**
   * Hands V3 storage nobody can reach any more to artifact cleanup, once it is a day old: content
   * snapshots that are not a blog's current content, in a kept release, an open Studio session or
   * an unfinished generation; and uploads that never finished (a crashed sync or publish).
   */
  async pruneV3Storage(at = new Date()): Promise<{ snapshots: number; uploads: number }> {
    const cutoff = new Date(at.getTime() - 24 * 60 * 60_000);
    return this.db.transaction(async (tx) => {
      const snapshots = await tx.execute<{ artifact_id: string }>(sql`
        delete from content_snapshots s
        where s.created_at < ${cutoff}
          and not exists (
            select 1 from blog_v3_state b
            where b.blog_id = s.blog_id and b.content_snapshot_id = s.id)
          and not exists (
            select 1 from published_releases r
            where r.blog_id = s.blog_id and r.content_snapshot_id = s.id)
          and not exists (
            select 1 from preview_sessions_v3 p
            where p.blog_id = s.blog_id
              and p.session -> 'session' ->> 'contentSnapshotId' = s.snapshot_hash)
          and not exists (
            select 1 from design_generations g
            where g.blog_id = s.blog_id and g.status in ('queued', 'running')
              and g.generation ->> 'contentSnapshotId' = s.snapshot_hash)
        returning s.artifact_id`);
      const artifactIds = snapshots.rows.map((row) => row.artifact_id);
      if (artifactIds.length)
        await tx
          .update(schema.artifacts)
          .set({ state: 'cleanup_pending' })
          .where(inArray(schema.artifacts.id, artifactIds));
      const uploads = await tx
        .update(schema.artifacts)
        .set({ state: 'cleanup_pending' })
        .where(and(eq(schema.artifacts.state, 'uploading'), lt(schema.artifacts.createdAt, cutoff)))
        .returning({ id: schema.artifacts.id });
      return { snapshots: artifactIds.length, uploads: uploads.length };
    });
  }
  async pruneTransientData(at = new Date()): Promise<TransientCleanupResult> {
    const operationCutoff = new Date(at.getTime() - 30 * 24 * 60 * 60_000);
    const usageCutoff = operationCutoff.toISOString().slice(0, 10);
    const rateLimitCutoff = Math.floor(at.getTime() / 1000) - 24 * 60 * 60;
    return this.db.transaction(async (tx) => {
      const agentPairings = await tx
        .delete(schema.agentPairings)
        .where(lte(schema.agentPairings.expiresAt, at))
        .returning({ id: schema.agentPairings.id });
      const agentGrants = await tx
        .delete(schema.agentGrants)
        .where(lte(schema.agentGrants.expiresAt, at))
        .returning({ id: schema.agentGrants.id });
      const agentUsage = await tx
        .delete(schema.agentDailyUsage)
        .where(lt(schema.agentDailyUsage.usageDate, usageCutoff))
        .returning({ date: schema.agentDailyUsage.usageDate });
      const agentRequests = await tx
        .delete(schema.agentRequests)
        .where(
          and(
            lt(schema.agentRequests.createdAt, operationCutoff),
            sql`(${schema.agentRequests.operationId} is null or not exists (select 1 from ${schema.operations} where ${schema.operations.id} = ${schema.agentRequests.operationId} and ${schema.operations.status} in ('queued', 'running')))`,
          ),
        )
        .returning({ key: schema.agentRequests.key });
      const previewSessions = await tx
        .delete(schema.previewSessions)
        .where(lte(schema.previewSessions.expiresAt, at))
        .returning({ id: schema.previewSessions.tokenHash });
      const operations = await tx
        .delete(schema.operations)
        .where(
          and(
            inArray(schema.operations.status, ['succeeded', 'failed']),
            lt(schema.operations.updatedAt, operationCutoff),
          ),
        )
        .returning({ id: schema.operations.id });
      const aiUsage = await tx
        .delete(schema.aiDailyUsage)
        .where(lt(schema.aiDailyUsage.usageDate, usageCutoff))
        .returning({ date: schema.aiDailyUsage.usageDate });
      const rateLimits = await tx
        .delete(schema.rateLimit)
        .where(lt(schema.rateLimit.lastRequest, rateLimitCutoff))
        .returning({ id: schema.rateLimit.id });
      return {
        previewSessions: previewSessions.length,
        operations: operations.length,
        aiUsage: aiUsage.length,
        rateLimits: rateLimits.length,
        agentPairings: agentPairings.length,
        agentGrants: agentGrants.length,
        agentUsage: agentUsage.length,
        agentRequests: agentRequests.length,
      };
    });
  }

  async beginBlogDeletion(userId: string): Promise<BlogDeletionPlan | null> {
    return this.db.transaction(async (tx) => {
      const [blog] = await tx
        .select()
        .from(schema.blogs)
        .where(eq(schema.blogs.userId, userId))
        .for('update');
      if (!blog) return null;
      const [active] = await tx
        .select({ id: schema.operations.id })
        .from(schema.operations)
        .where(
          and(
            eq(schema.operations.blogId, blog.id),
            inArray(schema.operations.status, ['queued', 'running']),
          ),
        );
      if (active) throw new Error('Blog already has an active operation');
      await tx.delete(schema.publishedReleases).where(eq(schema.publishedReleases.blogId, blog.id));
      // V3 content snapshots hold their artifacts, and the draft pointer holds a snapshot: release
      // both so the artifacts can go. Design revisions and sessions go with the blog row.
      await tx.delete(schema.blogV3State).where(eq(schema.blogV3State.blogId, blog.id));
      await tx.delete(schema.contentSnapshots).where(eq(schema.contentSnapshots.blogId, blog.id));
      await tx
        .update(schema.artifacts)
        .set({ state: 'cleanup_pending' })
        .where(eq(schema.artifacts.blogId, blog.id));
      await tx
        .update(schema.blogs)
        .set({ state: 'deleting', lastError: null, updatedAt: new Date() })
        .where(eq(schema.blogs.id, blog.id));
      const artifacts = await tx
        .select()
        .from(schema.artifacts)
        .where(eq(schema.artifacts.blogId, blog.id));
      return { blogId: blog.id, artifacts: artifacts.map(mapArtifact) };
    });
  }

  async noteBlogDeletionFailure(userId: string, blogId: string): Promise<void> {
    await this.db
      .update(schema.blogs)
      .set({
        state: 'deleting',
        lastError: 'Deletion could not finish. Retry to remove the remaining data.',
        updatedAt: new Date(),
      })
      .where(and(eq(schema.blogs.id, blogId), eq(schema.blogs.userId, userId)));
  }

  async finishBlogDeletion(userId: string, blogId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [blog] = await tx
        .select({ id: schema.blogs.id, state: schema.blogs.state })
        .from(schema.blogs)
        .where(and(eq(schema.blogs.id, blogId), eq(schema.blogs.userId, userId)))
        .for('update');
      if (!blog) return;
      if (blog.state !== 'deleting') throw new Error('Blog deletion has not started');
      const [artifact] = await tx
        .select({ id: schema.artifacts.id })
        .from(schema.artifacts)
        .where(eq(schema.artifacts.blogId, blogId))
        .limit(1);
      if (artifact) throw new Error('Blog artifacts remain');
      await tx.delete(schema.blogs).where(eq(schema.blogs.id, blogId));
    });
  }

  async finishAccountDeletion(
    userId: string,
    blogId: string | null,
    rateLimitKeys: string[],
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      if (blogId) {
        const [blog] = await tx
          .select({ state: schema.blogs.state })
          .from(schema.blogs)
          .where(and(eq(schema.blogs.id, blogId), eq(schema.blogs.userId, userId)))
          .for('update');
        if (!blog) throw new Error('Blog not found');
        if (blog.state !== 'deleting') throw new Error('Blog deletion has not started');
        const [artifact] = await tx
          .select({ id: schema.artifacts.id })
          .from(schema.artifacts)
          .where(eq(schema.artifacts.blogId, blogId))
          .limit(1);
        if (artifact) throw new Error('Blog artifacts remain');
      }
      await tx
        .delete(schema.aiDailyUsage)
        .where(and(eq(schema.aiDailyUsage.scope, 'user'), eq(schema.aiDailyUsage.subject, userId)));
      await tx.delete(schema.agentDailyUsage).where(eq(schema.agentDailyUsage.subject, userId));
      if (rateLimitKeys.length > 0)
        await tx.delete(schema.rateLimit).where(inArray(schema.rateLimit.key, rateLimitKeys));
      await tx.delete(schema.user).where(eq(schema.user.id, userId));
    });
  }
}
