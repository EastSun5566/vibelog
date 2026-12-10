import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { SourceProfile } from '@vibelog/engine';

/** A design as V2 stored it. Nothing reads it any more; it is kept until the V2 data is dropped. */
type LegacyDesign = Record<string, unknown>;

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

export const user = pgTable('user', {
  id: uuid('id')
    .default(sql`pg_catalog.gen_random_uuid()`)
    .primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  ...timestamps,
});
export const session = pgTable(
  'session',
  {
    id: uuid('id')
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    token: text('token').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (table) => [index('session_user_id_idx').on(table.userId)],
);
export const account = pgTable(
  'account',
  {
    id: uuid('id')
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text('scope'),
    password: text('password'),
    ...timestamps,
  },
  (table) => [index('account_user_id_idx').on(table.userId)],
);
export const verification = pgTable(
  'verification',
  {
    id: uuid('id')
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [index('verification_identifier_idx').on(table.identifier)],
);
export const rateLimit = pgTable('rate_limit', {
  id: uuid('id')
    .default(sql`pg_catalog.gen_random_uuid()`)
    .primaryKey(),
  key: text('key').notNull().unique(),
  count: integer('count').notNull(),
  lastRequest: integer('last_request').notNull(),
});

export const blogs = pgTable(
  'blogs',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    username: text('username').notNull(),
    hackmdUsername: text('hackmd_username').notNull(),
    title: text('title'),
    description: text('description'),
    author: text('author'),
    language: text('language').notNull().default('zh-Hant'),
    state: text('state', { enum: ['syncing', 'ready', 'failed', 'deleting'] }).notNull(),
    lastError: text('last_error'),
    sourceArtifactId: uuid('source_artifact_id'),
    draftArtifactId: uuid('draft_artifact_id'),
    draftDesignRevisionId: uuid('draft_design_revision_id'),
    contentVersion: integer('content_version').notNull().default(0),
    contentProfile: jsonb('content_profile').$type<SourceProfile | null>(),
    contentManifest: jsonb('content_manifest').$type<unknown[] | null>(),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    /** Set when the writer proved they own the HackMD account with one of its API tokens. */
    hackmdVerifiedAt: timestamp('hackmd_verified_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('blogs_one_per_user').on(table.userId),
    uniqueIndex('blogs_username_unique').on(table.username),
    // A HackMD account backs at most one verified blog; older unverified blogs are unaffected.
    uniqueIndex('blogs_verified_hackmd_unique')
      .on(sql`lower(${table.hackmdUsername})`)
      .where(sql`${table.hackmdVerifiedAt} is not null`),
    check('blogs_handle_check', sql`${table.username} ~ '^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])?$'`),
    check('blogs_state_check', sql`${table.state} in ('syncing','ready','failed','deleting')`),
  ],
);
export const artifacts = pgTable(
  'artifacts',
  {
    id: uuid('id').primaryKey(),
    blogId: uuid('blog_id')
      .notNull()
      .references(() => blogs.id, { onDelete: 'cascade' }),
    /** `content` holds a V3 content snapshot (manifest and post bodies). */
    kind: text('kind', { enum: ['source', 'draft', 'release', 'content'] }).notNull(),
    keyPrefix: text('key_prefix').notNull().unique(),
    state: text('state', { enum: ['uploading', 'ready', 'cleanup_pending'] }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    readyAt: timestamp('ready_at', { withTimezone: true }),
  },
  (table) => [
    index('artifacts_blog_idx').on(table.blogId),
    check('artifacts_kind_check', sql`${table.kind} in ('source','draft','release','content')`),
    check('artifacts_state_check', sql`${table.state} in ('uploading','ready','cleanup_pending')`),
  ],
);
export const themeRevisions = pgTable(
  'theme_revisions',
  {
    id: uuid('id').primaryKey(),
    blogId: uuid('blog_id')
      .notNull()
      .references(() => blogs.id, { onDelete: 'cascade' }),
    config: jsonb('config').$type<LegacyDesign>().notNull(),
    prompt: text('prompt'),
    description: text('description').notNull(),
    source: text('source', { enum: ['system', 'ai', 'manual', 'agent'] })
      .notNull()
      .default('system'),
    active: boolean('active').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('theme_revisions_blog_idx').on(table.blogId),
    uniqueIndex('theme_revisions_one_active')
      .on(table.blogId)
      .where(sql`${table.active}`),
  ],
);
export const operations = pgTable(
  'operations',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    blogId: uuid('blog_id')
      .notNull()
      .references(() => blogs.id, { onDelete: 'cascade' }),
    type: text('type', {
      // The design types are V2's; old rows keep them. `design_generation` runs a V3 agent run.
      enum: [
        'sync',
        'generate_design',
        'apply_design',
        'activate_design',
        'publish',
        'design_generation',
      ],
    }).notNull(),
    status: text('status', { enum: ['queued', 'running', 'succeeded', 'failed'] }).notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    result: jsonb('result').$type<Record<string, unknown> | null>(),
    errorMessage: text('error_message'),
    attempts: integer('attempts').notNull().default(0),
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('operations_one_active_per_blog')
      .on(table.blogId)
      .where(sql`${table.status} in ('queued','running')`),
    index('operations_claim_idx').on(table.status, table.leaseExpiresAt),
    check(
      'operations_type_check',
      sql`${table.type} in ('sync','generate_design','apply_design','activate_design','publish','design_generation')`,
    ),
    check(
      'operations_status_check',
      sql`${table.status} in ('queued','running','succeeded','failed')`,
    ),
  ],
);
export const operationOutbox = pgTable(
  'operation_outbox',
  {
    id: uuid('id').primaryKey(),
    operationId: uuid('operation_id')
      .notNull()
      .unique()
      .references(() => operations.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull().default('operation.requested'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('operation_outbox_pending_idx').on(table.dispatchedAt, table.createdAt)],
);
export const publishedReleases = pgTable(
  'published_releases',
  {
    id: uuid('id').primaryKey(),
    blogId: uuid('blog_id')
      .notNull()
      .references(() => blogs.id, { onDelete: 'cascade' }),
    /** The V2 theme a V2 release was built from. Null on V3 releases. */
    themeRevisionId: uuid('theme_revision_id').references(() => themeRevisions.id),
    contentVersion: integer('content_version').notNull().default(0),
    snapshot: jsonb('snapshot').$type<Record<string, unknown> | null>(),
    artifactId: uuid('artifact_id')
      .notNull()
      .references(() => artifacts.id),
    active: boolean('active').notNull().default(false),
    /** V3 releases: the exact engine, content and design they were built from. Null on V2. */
    engineVersion: text('engine_version'),
    contentSnapshotId: uuid('content_snapshot_id'),
    designRevisionV3Id: uuid('design_revision_v3_id'),
    /** V3 releases: the hash of the validated release manifest the uploaded files match. */
    manifestHash: text('manifest_hash'),
    /** V3 releases: how many files the release has and their total size. */
    fileCount: integer('file_count'),
    totalBytes: bigint('total_bytes', { mode: 'number' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('published_releases_blog_idx').on(table.blogId),
    foreignKey({
      name: 'published_releases_content_snapshot_fk',
      columns: [table.blogId, table.contentSnapshotId],
      foreignColumns: [contentSnapshots.blogId, contentSnapshots.id],
    }),
    foreignKey({
      name: 'published_releases_design_v3_fk',
      columns: [table.blogId, table.designRevisionV3Id],
      foreignColumns: [designRevisionsV3.blogId, designRevisionsV3.id],
    }),
    // A V2 release names its theme and nothing of V3; a V3 release names everything of V3 and
    // no theme.
    check(
      'published_releases_v3_check',
      sql`case when ${table.engineVersion} is null then ${table.themeRevisionId} is not null and ${table.contentSnapshotId} is null and ${table.designRevisionV3Id} is null and ${table.manifestHash} is null else ${table.themeRevisionId} is null and ${table.contentSnapshotId} is not null and ${table.designRevisionV3Id} is not null and ${table.manifestHash} is not null and ${table.manifestHash} ~ '^[0-9a-f]{64}$' end`,
    ),
    uniqueIndex('published_releases_one_active')
      .on(table.blogId)
      .where(sql`${table.active}`),
  ],
);
/**
 * V3 design files, stored once per distinct content (`hash` is the engine's `workspaceHash`).
 * Rows are never updated; the engine limits a workspace to 512 KiB.
 */
export const designWorkspaces = pgTable(
  'design_workspaces',
  {
    hash: text('hash').primaryKey(),
    files: jsonb('files').$type<Record<string, string>>().notNull(),
    bytes: integer('bytes').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('design_workspaces_hash_check', sql`${table.hash} ~ '^[0-9a-f]{64}$'`),
    check('design_workspaces_bytes_check', sql`${table.bytes} between 0 and 524288`),
  ],
);
/** V3 design revisions: immutable, each pointing at its parent in the same blog. */
export const designRevisionsV3 = pgTable(
  'design_revisions_v3',
  {
    id: uuid('id').primaryKey(),
    blogId: uuid('blog_id')
      .notNull()
      .references(() => blogs.id, { onDelete: 'cascade' }),
    parentId: uuid('parent_id'),
    workspaceHash: text('workspace_hash')
      .notNull()
      .references(() => designWorkspaces.hash),
    engineVersion: text('engine_version').notNull(),
    source: text('source', { enum: ['system', 'ai', 'manual', 'agent'] }).notNull(),
    prompt: text('prompt'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('design_revisions_v3_blog_idx').on(table.blogId, table.createdAt),
    unique('design_revisions_v3_blog_id_unique').on(table.blogId, table.id),
    // The parent must be a revision of the same blog.
    foreignKey({
      name: 'design_revisions_v3_parent_fk',
      columns: [table.blogId, table.parentId],
      foreignColumns: [table.blogId, table.id],
    }),
    check(
      'design_revisions_v3_source_check',
      sql`${table.source} in ('system','ai','manual','agent')`,
    ),
  ],
);
/** V3 content snapshots: immutable, stored in an artifact of kind `content`. */
export const contentSnapshots = pgTable(
  'content_snapshots',
  {
    id: uuid('id').primaryKey(),
    blogId: uuid('blog_id')
      .notNull()
      .references(() => blogs.id, { onDelete: 'cascade' }),
    /** The engine's snapshot id: a hash of the processed content. */
    snapshotHash: text('snapshot_hash').notNull(),
    artifactId: uuid('artifact_id')
      .notNull()
      .references(() => artifacts.id),
    schemaVersion: integer('schema_version').notNull(),
    postCount: integer('post_count').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('content_snapshots_blog_hash_unique').on(table.blogId, table.snapshotHash),
    unique('content_snapshots_blog_id_unique').on(table.blogId, table.id),
    check('content_snapshots_hash_check', sql`${table.snapshotHash} ~ '^[0-9a-f]{64}$'`),
    check('content_snapshots_post_count_check', sql`${table.postCount} >= 0`),
  ],
);
/**
 * A blog's V3 pointers, kept apart from `blogs` so V2 rows and code are untouched. A row exists
 * once a blog has V3 content or a V3 design.
 */
export const blogV3State = pgTable(
  'blog_v3_state',
  {
    blogId: uuid('blog_id')
      .primaryKey()
      .references(() => blogs.id, { onDelete: 'cascade' }),
    /** The content the draft and the next publish use. */
    contentSnapshotId: uuid('content_snapshot_id'),
    /** The design being edited. */
    draftDesignRevisionId: uuid('draft_design_revision_id'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The pointers can only name this blog's own snapshot and revision.
    foreignKey({
      name: 'blog_v3_state_content_snapshot_fk',
      columns: [table.blogId, table.contentSnapshotId],
      foreignColumns: [contentSnapshots.blogId, contentSnapshots.id],
    }),
    foreignKey({
      name: 'blog_v3_state_draft_design_fk',
      columns: [table.blogId, table.draftDesignRevisionId],
      foreignColumns: [designRevisionsV3.blogId, designRevisionsV3.id],
    }),
  ],
);
export const previewSessions = pgTable('preview_sessions', {
  tokenHash: text('token_hash').primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  blogId: uuid('blog_id')
    .notNull()
    .references(() => blogs.id, { onDelete: 'cascade' }),
  themeConfig: jsonb('theme_config').$type<LegacyDesign | null>(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
/**
 * V3 Studio sessions (the engine's `PreviewSession`). The whole session is one JSON value,
 * replaced by compare-and-swap on `version`; the token hash is the preview URL's capability.
 */
export const previewSessionsV3 = pgTable(
  'preview_sessions_v3',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    blogId: uuid('blog_id')
      .notNull()
      .references(() => blogs.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    version: integer('version').notNull(),
    session: jsonb('session').$type<Record<string, unknown>>().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('preview_sessions_v3_token_unique').on(table.tokenHash),
    index('preview_sessions_v3_expires_idx').on(table.expiresAt),
    check('preview_sessions_v3_version_check', sql`${table.version} >= 0`),
  ],
);

/** V3 design agent runs (the engine's `Generation`); at most one unfinished run per blog. */
export const designGenerations = pgTable(
  'design_generations',
  {
    id: uuid('id').primaryKey(),
    blogId: uuid('blog_id')
      .notNull()
      .references(() => blogs.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    status: text('status', {
      enum: ['queued', 'running', 'completed', 'failed', 'cancelled'],
    }).notNull(),
    generation: jsonb('generation').$type<Record<string, unknown>>().notNull(),
    cancelRequested: boolean('cancel_requested').notNull().default(false),
    /** The last event's sequence number; events are numbered under this row's lock. */
    lastSeq: integer('last_seq').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('design_generations_one_unfinished')
      .on(table.blogId)
      .where(sql`${table.status} in ('queued','running')`),
    index('design_generations_finished_idx').on(table.finishedAt),
    check(
      'design_generations_status_check',
      sql`${table.status} in ('queued','running','completed','failed','cancelled')`,
    ),
  ],
);

/** A generation's event log, numbered from 1 (ADR-023). */
export const designGenerationEvents = pgTable(
  'design_generation_events',
  {
    generationId: uuid('generation_id')
      .notNull()
      .references(() => designGenerations.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    event: jsonb('event').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.generationId, table.seq] }),
    check('design_generation_events_seq_check', sql`${table.seq} > 0`),
  ],
);

export const aiDailyUsage = pgTable(
  'ai_daily_usage',
  {
    usageDate: date('usage_date').notNull(),
    scope: text('scope', { enum: ['user', 'global'] }).notNull(),
    subject: text('subject').notNull(),
    count: integer('count').notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.usageDate, table.scope, table.subject] }),
    check('ai_usage_scope_check', sql`${table.scope} in ('user','global')`),
    check('ai_usage_count_check', sql`${table.count} >= 0`),
  ],
);

/**
 * Anonymous previews of a public HackMD profile, shared by every visitor of vibelog.org/@name.
 * The row is also its own job: `generation` increments for each rebuild and the lease guards it.
 * Its artifacts live in object storage under their own IDs, outside the per-blog artifacts table.
 */
export const profilePreviews = pgTable(
  'profile_previews',
  {
    id: uuid('id').primaryKey(),
    nameKey: text('name_key').notNull().unique(),
    hackmdUsername: text('hackmd_username').notNull(),
    label: text('label').notNull().unique(),
    state: text('state', { enum: ['queued', 'building', 'ready', 'failed'] }).notNull(),
    stage: text('stage'),
    generation: integer('generation').notNull().default(1),
    attempts: integer('attempts').notNull().default(0),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    sourceArtifactId: uuid('source_artifact_id'),
    draftArtifactId: uuid('draft_artifact_id'),
    design: jsonb('design').$type<LegacyDesign | null>(),
    designSource: text('design_source', { enum: ['preset', 'ai'] }),
    language: text('language'),
    title: text('title'),
    author: text('author'),
    contentProfile: jsonb('content_profile').$type<SourceProfile | null>(),
    errorMessage: text('error_message'),
    generatedAt: timestamp('generated_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    index('profile_previews_state_idx').on(table.state, table.updatedAt),
    check(
      'profile_previews_state_check',
      sql`${table.state} in ('queued','building','ready','failed')`,
    ),
    check(
      'profile_previews_design_source_check',
      sql`${table.designSource} is null or ${table.designSource} in ('preset','ai')`,
    ),
  ],
);

export const authSchema = { user, session, account, verification, rateLimit };

export const agentPairings = pgTable('agent_pairings', {
  canPublish: boolean('can_publish').notNull().default(false),
  id: uuid('id').primaryKey(),
  deviceHash: text('device_hash').notNull().unique(),
  userCode: text('user_code').notNull().unique(),
  userId: uuid('user_id').references(() => user.id, { onDelete: 'cascade' }),
  status: text('status', { enum: ['pending', 'approved', 'denied', 'consumed'] })
    .notNull()
    .default('pending'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  ...timestamps,
});
export const agentGrants = pgTable(
  'agent_grants',
  {
    canPublish: boolean('can_publish').notNull().default(false),
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('agent_grants_user_idx').on(table.userId)],
);
export const agentRequests = pgTable(
  'agent_requests',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    response: jsonb('response').$type<Record<string, unknown>>().notNull(),
    operationId: uuid('operation_id').references(() => operations.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.key] })],
);
export const agentDailyUsage = pgTable(
  'agent_daily_usage',
  {
    usageDate: date('usage_date').notNull(),
    subject: text('subject').notNull(),
    count: integer('count').notNull(),
  },
  (table) => [primaryKey({ columns: [table.usageDate, table.subject] })],
);
