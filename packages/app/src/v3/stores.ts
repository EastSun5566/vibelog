import { createHash, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, min, sql } from 'drizzle-orm';
import {
  DesignStoreError,
  GenerationEndedError,
  isTerminal,
  isTerminalEvent,
  MAX_REVISION_PAGE,
  workspaceHash,
  type DesignRevision,
  type DesignStore,
  type DesignWorkspace,
  type DraftPointer,
  type Generation,
  type GenerationEvent,
  type GenerationStore,
  type PreviewSession,
  type PreviewSessionStore,
  type WorkspaceState,
} from '@vibelog/engine';
import type { AppDatabase } from '../database.js';
import * as schema from '../schema.js';

/** The PostgreSQL error code behind a failed query (drizzle wraps the driver's error). */
export function postgresCode(cause: unknown): string | null {
  let current: unknown = cause;
  while (current && typeof current === 'object') {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/u.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}
const UNIQUE_VIOLATION = '23505';

const workspaceBytes = (workspace: DesignWorkspace) =>
  Object.values(workspace.files).reduce(
    (total, content) => total + Buffer.byteLength(content, 'utf8'),
    0,
  );

function mapRevision(row: typeof schema.designRevisionsV3.$inferSelect): DesignRevision {
  return {
    id: row.id,
    blogId: row.blogId,
    parentId: row.parentId,
    workspaceHash: row.workspaceHash,
    engineVersion: row.engineVersion,
    source: row.source,
    prompt: row.prompt,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Design revisions and their content-addressed workspaces (`design_revisions_v3`). */
export function createPostgresDesignStore(database: AppDatabase): DesignStore {
  return {
    async putWorkspace(workspace) {
      const hash = workspaceHash(workspace);
      await database.db
        .insert(schema.designWorkspaces)
        .values({ hash, files: { ...workspace.files }, bytes: workspaceBytes(workspace) })
        .onConflictDoNothing();
      return hash;
    },
    async getWorkspace(hash) {
      const [row] = await database.db
        .select({ files: schema.designWorkspaces.files })
        .from(schema.designWorkspaces)
        .where(eq(schema.designWorkspaces.hash, hash));
      return row ? { files: Object.freeze({ ...row.files }) } : null;
    },
    async createRevision(revision) {
      const [workspace] = await database.db
        .select({ hash: schema.designWorkspaces.hash })
        .from(schema.designWorkspaces)
        .where(eq(schema.designWorkspaces.hash, revision.workspaceHash));
      if (!workspace)
        throw new DesignStoreError('workspace-missing', 'Store the workspace before the revision');
      if (revision.parentId !== null) {
        const [parent] = await database.db
          .select({ blogId: schema.designRevisionsV3.blogId })
          .from(schema.designRevisionsV3)
          .where(eq(schema.designRevisionsV3.id, revision.parentId));
        if (!parent) throw new DesignStoreError('parent-missing', 'Unknown parent revision');
        if (parent.blogId !== revision.blogId)
          throw new DesignStoreError('parent-other-blog', 'The parent belongs to another blog');
      }
      const [row] = await database.db
        .insert(schema.designRevisionsV3)
        .values({ ...revision, id: randomUUID() })
        .returning();
      if (!row) throw new Error('The design revision was not stored');
      return mapRevision(row);
    },
    async getRevision(id) {
      const [row] = await database.db
        .select()
        .from(schema.designRevisionsV3)
        .where(eq(schema.designRevisionsV3.id, id));
      return row ? mapRevision(row) : null;
    },
    async listRevisions(blogId, { limit = 20 } = {}) {
      const rows = await database.db
        .select()
        .from(schema.designRevisionsV3)
        .where(eq(schema.designRevisionsV3.blogId, blogId))
        .orderBy(desc(schema.designRevisionsV3.createdAt), desc(schema.designRevisionsV3.id))
        .limit(Math.max(1, Math.min(limit, MAX_REVISION_PAGE)));
      return rows.map(mapRevision);
    },
  };
}

/** The blog's draft design (`blog_v3_state.draft_design_revision_id`), moved by compare-and-swap. */
export function createPostgresDraftPointer(database: AppDatabase): DraftPointer {
  return {
    async get(blogId) {
      const [row] = await database.db
        .select({ id: schema.blogV3State.draftDesignRevisionId })
        .from(schema.blogV3State)
        .where(eq(schema.blogV3State.blogId, blogId));
      return row?.id ?? null;
    },
    async set(blogId, revisionId, expected) {
      const now = new Date();
      if (expected === null) {
        const rows = await database.db
          .insert(schema.blogV3State)
          .values({ blogId, draftDesignRevisionId: revisionId, updatedAt: now })
          .onConflictDoUpdate({
            target: schema.blogV3State.blogId,
            set: { draftDesignRevisionId: revisionId, updatedAt: now },
            setWhere: isNull(schema.blogV3State.draftDesignRevisionId),
          })
          .returning({ blogId: schema.blogV3State.blogId });
        return rows.length === 1;
      }
      const rows = await database.db
        .update(schema.blogV3State)
        .set({ draftDesignRevisionId: revisionId, updatedAt: now })
        .where(
          and(
            eq(schema.blogV3State.blogId, blogId),
            eq(schema.blogV3State.draftDesignRevisionId, expected),
          ),
        )
        .returning({ blogId: schema.blogV3State.blogId });
      return rows.length === 1;
    },
  };
}

/**
 * A session as stored: the current and recent workspace states mostly share their files, so
 * each distinct file text is kept once and the states name it by hash.
 */
interface StoredSession {
  session: Omit<PreviewSession, 'state' | 'recent'>;
  states: { sequence: number; hash: string; files: Record<string, string> }[];
  texts: Record<string, string>;
}
const textKey = (text: string) => createHash('sha256').update(text).digest('base64url');

export function encodeSession(session: PreviewSession): StoredSession {
  const texts: Record<string, string> = {};
  const { state, recent, ...rest } = session;
  const states = [...recent, state].map((item) => ({
    sequence: item.sequence,
    hash: item.hash,
    files: Object.fromEntries(
      Object.entries(item.workspace.files).map(([path, text]) => {
        const key = textKey(text);
        texts[key] = text;
        return [path, key];
      }),
    ),
  }));
  return { session: rest, states, texts };
}

export function decodeSession(stored: StoredSession): PreviewSession {
  const states: WorkspaceState[] = stored.states.map((item) => ({
    sequence: item.sequence,
    hash: item.hash,
    workspace: {
      files: Object.fromEntries(
        Object.entries(item.files).map(([path, key]) => {
          const text = stored.texts[key];
          if (text === undefined) throw new Error('A stored preview session is damaged');
          return [path, text];
        }),
      ),
    },
  }));
  const state = states.pop();
  if (!state) throw new Error('A stored preview session has no state');
  return { ...stored.session, state, recent: states };
}

/** Studio sessions (`preview_sessions_v3`), replaced whole by compare-and-swap on `version`. */
export function createPostgresPreviewSessionStore(
  database: AppDatabase,
): PreviewSessionStore & { deleteExpired(at?: Date): Promise<number> } {
  const read = async (where: ReturnType<typeof eq>) => {
    const [row] = await database.db
      .select({ session: schema.previewSessionsV3.session })
      .from(schema.previewSessionsV3)
      .where(where);
    return row ? decodeSession(row.session as unknown as StoredSession) : null;
  };
  return {
    async create(session) {
      await database.db.insert(schema.previewSessionsV3).values({
        id: session.id,
        userId: session.userId,
        blogId: session.blogId,
        tokenHash: session.tokenHash,
        version: session.version,
        session: encodeSession(session) as unknown as Record<string, unknown>,
        expiresAt: new Date(session.expiresAt),
      });
    },
    get: (id) => read(eq(schema.previewSessionsV3.id, id)),
    findByTokenHash: (tokenHash) => read(eq(schema.previewSessionsV3.tokenHash, tokenHash)),
    async update(session, expectedVersion) {
      const rows = await database.db
        .update(schema.previewSessionsV3)
        .set({
          tokenHash: session.tokenHash,
          version: session.version,
          session: encodeSession(session) as unknown as Record<string, unknown>,
          expiresAt: new Date(session.expiresAt),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.previewSessionsV3.id, session.id),
            eq(schema.previewSessionsV3.version, expectedVersion),
          ),
        )
        .returning({ id: schema.previewSessionsV3.id });
      return rows.length === 1;
    },
    async delete(id) {
      await database.db.delete(schema.previewSessionsV3).where(eq(schema.previewSessionsV3.id, id));
    },
    async deleteExpired(at = new Date()) {
      const rows = await database.db
        .delete(schema.previewSessionsV3)
        .where(lte(schema.previewSessionsV3.expiresAt, at))
        .returning({ id: schema.previewSessionsV3.id });
      return rows.length;
    },
  };
}

export interface PostgresGenerationStoreOptions {
  /** How often `wait` looks for new events; another process appends them. */
  pollMs?: number;
  /** Events kept per generation; older ones are dropped (readers see `firstSeq` move). */
  maxEvents?: number;
}

/**
 * Generations and their event logs (`design_generations`, `design_generation_events`). The web
 * process that streams events and the worker that runs the agent share them through Postgres.
 */
export function createPostgresGenerationStore(
  database: AppDatabase,
  options: PostgresGenerationStoreOptions = {},
): GenerationStore {
  const pollMs = options.pollMs ?? 300;
  const maxEvents = options.maxEvents ?? 5_000;
  const row = (generation: Generation) => ({
    status: generation.status,
    generation: generation as unknown as Record<string, unknown>,
    finishedAt: generation.finishedAt ? new Date(generation.finishedAt) : null,
  });
  const lastSeq = async (id: string) => {
    const [found] = await database.db
      .select({ lastSeq: schema.designGenerations.lastSeq })
      .from(schema.designGenerations)
      .where(eq(schema.designGenerations.id, id));
    return found?.lastSeq ?? null;
  };
  return {
    async create(generation) {
      try {
        await database.db.insert(schema.designGenerations).values({
          id: generation.id,
          blogId: generation.blogId,
          userId: generation.ownerId,
          ...row(generation),
          createdAt: new Date(generation.createdAt),
        });
        return true;
      } catch (cause) {
        if (postgresCode(cause) === UNIQUE_VIOLATION) return false;
        throw cause;
      }
    },
    async get(id) {
      const [found] = await database.db
        .select({ generation: schema.designGenerations.generation })
        .from(schema.designGenerations)
        .where(eq(schema.designGenerations.id, id));
      return found ? (found.generation as unknown as Generation) : null;
    },
    async update(generation) {
      // A stale copy of a running generation never takes an ended one back to running.
      await database.db
        .update(schema.designGenerations)
        .set(row(generation))
        .where(
          isTerminal(generation.status)
            ? eq(schema.designGenerations.id, generation.id)
            : and(
                eq(schema.designGenerations.id, generation.id),
                inArray(schema.designGenerations.status, ['queued', 'running']),
              ),
        );
    },
    async remove(id) {
      await database.db.delete(schema.designGenerations).where(eq(schema.designGenerations.id, id));
    },
    async unfinished() {
      const rows = await database.db
        .select({ generation: schema.designGenerations.generation })
        .from(schema.designGenerations)
        .where(inArray(schema.designGenerations.status, ['queued', 'running']));
      return rows.map((found) => found.generation as unknown as Generation);
    },
    async append(id, body) {
      return database.db.transaction(async (tx) => {
        // The update takes the row lock, so concurrent appends number their events in order.
        // After the generation ended, only its terminal event is taken.
        const [numbered] = await tx
          .update(schema.designGenerations)
          .set({ lastSeq: sql`${schema.designGenerations.lastSeq} + 1` })
          .where(
            isTerminalEvent(body as GenerationEvent)
              ? eq(schema.designGenerations.id, id)
              : and(
                  eq(schema.designGenerations.id, id),
                  inArray(schema.designGenerations.status, ['queued', 'running']),
                ),
          )
          .returning({ seq: schema.designGenerations.lastSeq });
        if (!numbered) {
          const [exists] = await tx
            .select({ id: schema.designGenerations.id })
            .from(schema.designGenerations)
            .where(eq(schema.designGenerations.id, id));
          throw exists ? new GenerationEndedError(id) : new Error(`No generation ${id}`);
        }
        const event = { ...body, seq: numbered.seq } as GenerationEvent;
        await tx.insert(schema.designGenerationEvents).values({
          generationId: id,
          seq: numbered.seq,
          event: event as unknown as Record<string, unknown>,
        });
        if (numbered.seq > maxEvents)
          await tx
            .delete(schema.designGenerationEvents)
            .where(
              and(
                eq(schema.designGenerationEvents.generationId, id),
                lte(schema.designGenerationEvents.seq, numbered.seq - maxEvents),
              ),
            );
        return event;
      });
    },
    async events(id, afterSeq, limit) {
      const [first] = await database.db
        .select({ seq: min(schema.designGenerationEvents.seq) })
        .from(schema.designGenerationEvents)
        .where(eq(schema.designGenerationEvents.generationId, id));
      const rows = await database.db
        .select({ event: schema.designGenerationEvents.event })
        .from(schema.designGenerationEvents)
        .where(
          and(
            eq(schema.designGenerationEvents.generationId, id),
            gt(schema.designGenerationEvents.seq, afterSeq),
          ),
        )
        .orderBy(asc(schema.designGenerationEvents.seq))
        .limit(Math.max(0, limit));
      return {
        events: rows.map((found) => found.event as unknown as GenerationEvent),
        firstSeq: first?.seq ?? null,
      };
    },
    async wait(id, afterSeq, { signal, timeoutMs }) {
      const deadline = Date.now() + timeoutMs;
      while (!signal?.aborted) {
        const last = await lastSeq(id);
        if (last === null || last > afterSeq) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, Math.min(pollMs, remaining));
          signal?.addEventListener('abort', done, { once: true });
        });
      }
    },
    async requestCancel(id) {
      await database.db
        .update(schema.designGenerations)
        .set({ cancelRequested: true })
        .where(eq(schema.designGenerations.id, id));
    },
    async cancelRequested(id) {
      const [found] = await database.db
        .select({ cancel: schema.designGenerations.cancelRequested })
        .from(schema.designGenerations)
        .where(eq(schema.designGenerations.id, id));
      return found?.cancel ?? false;
    },
    async prune(before) {
      const rows = await database.db
        .delete(schema.designGenerations)
        .where(lt(schema.designGenerations.finishedAt, new Date(before)))
        .returning({ id: schema.designGenerations.id });
      return rows.length;
    },
  };
}
