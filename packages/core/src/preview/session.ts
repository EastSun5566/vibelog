import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { postsToCheck, type PostToCheck } from '../content/fit.js';
import type { ContentSnapshot } from '../content/types.js';
import type { ApplyChangesInput } from '../design/changes.js';
import {
  saveDesignRevision,
  type DesignRevision,
  type DesignRevisionSource,
  type DesignStore,
} from '../design/revisions.js';
import type { DesignWorkspace } from '../design/workspace.js';
import { PLATFORM_CSS, PLATFORM_CSS_PATH, SYNTAX_CSS_PATH } from '../renderer/platform-css.js';
import type { Renderer } from '../renderer/renderer.js';
import type { ReadabilityReport } from '../security/readability.js';
import { findRoute } from '../routes/manifest.js';
import { DiagnosticError, type Diagnostic } from '../shared/diagnostics.js';
import { ENGINE_VERSION } from '../version.js';
import {
  applyTransaction,
  checkDesign,
  initialWorkspaceState,
  type TransactionResult,
  type WorkspaceState,
} from '../workspace/transaction.js';
import { diffWorkspaces, type FileDiff } from './diff.js';
import { MAX_STYLE_DRAFT_LENGTH, PREVIEW_RUNTIME_PATH, previewRuntimeScript } from './runtime.js';
import type { PreviewSearchCache } from './search.js';

/**
 * A writer's editing session: the design being edited, separate from the committed draft.
 * Accepted transactions move `state` forward without writing history; `save` commits the
 * state as a design revision.
 */
export interface PreviewSession {
  id: string;
  blogId: string;
  userId: string;
  contentSnapshotId: string;
  /** The committed revision the edits start from: the blog's draft when the session last saw it. */
  baseDesignRevisionId: string;
  /** `workspaceHash` of the base revision; the session has unsaved edits when `state` differs. */
  baseWorkspaceHash: string;
  state: WorkspaceState;
  /** Earlier accepted states, newest last, so a page still loading one can finish. */
  recent: WorkspaceState[];
  /** The route the writer is looking at, e.g. `/blog/hello/`. */
  currentRoute: string;
  /** SHA-256 of the capability token in preview URLs. The token itself is never stored. */
  tokenHash: string;
  expiresAt: string;
  /** Revisions `undo` stepped back from, newest last; cleared by any new revision. */
  redo: string[];
  /** The design agent run that holds the session, if any; manual edits wait until it ends. */
  generationId: string | null;
  /** Increases with every stored change of the session, for compare-and-swap updates. */
  version: number;
}

/** Where sessions live: memory for one process, a database table for several. */
export interface PreviewSessionStore {
  create(session: PreviewSession): Promise<void>;
  get(id: string): Promise<PreviewSession | null>;
  findByTokenHash(tokenHash: string): Promise<PreviewSession | null>;
  /** Replaces the session if its stored `version` is `expectedVersion`; false otherwise. */
  update(session: PreviewSession, expectedVersion: number): Promise<boolean>;
  delete(id: string): Promise<void>;
}

/** Which revision is a blog's draft, e.g. `blog_v3_state.draft_design_revision_id`. */
export interface DraftPointer {
  get(blogId: string): Promise<string | null>;
  /** Points the draft at `revisionId` if it still points at `expected`; false otherwise. */
  set(blogId: string, revisionId: string, expected: string | null): Promise<boolean>;
}

/** The blog's content: the current snapshot to open a session with, and snapshots by id. */
export interface ContentProvider {
  current(blogId: string): Promise<ContentSnapshot>;
  get(blogId: string, snapshotId: string): Promise<ContentSnapshot | null>;
}

export type PreviewErrorCode =
  /** No such session for this user, or it expired. */
  | 'not-found'
  /** The session moved on since the caller read it; read it again. */
  | 'conflict'
  /** Another session committed a new draft; open the session again. */
  | 'draft-changed'
  /** Undo, redo or restore would drop edits that are not saved. */
  | 'unsaved-changes'
  | 'nothing-to-undo'
  | 'nothing-to-redo'
  | 'invalid-route'
  /** The design agent is editing this session; manual changes are refused until it ends. */
  | 'generation-running'
  /** The blog's content changed since the session opened; an AI commit is refused. */
  | 'content-changed';

/** A session write lost the compare-and-swap to another process; retried by `locked`. */
class StaleSessionError extends Error {
  constructor() {
    super('The session changed while it was being updated');
    this.name = 'StaleSessionError';
  }
}

export class PreviewError extends Error {
  constructor(
    readonly code: PreviewErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PreviewError';
  }
}

/** What a preview server sends for one request under a capability URL. */
export type PreviewResponse =
  | { kind: 'page'; status: 200 | 404; html: string; diagnostics: Diagnostic[] }
  | { kind: 'asset'; contentType: string; body: string | Buffer; immutable: boolean }
  /** The route could not be rendered with this design; the diagnostics say why. */
  | { kind: 'error'; diagnostics: Diagnostic[] }
  /** The sequence is too old to be kept; the Studio loads the current one. */
  | { kind: 'gone'; sequence: number }
  | { kind: 'not-found' };

/** What a revision's change summary is read from (ADR-041). */
export interface RevisionFiles {
  /** The blog's first design: it has no version before it. */
  first: boolean;
  before: Record<string, string>;
  after: Record<string, string>;
}

/** A session as the Studio sees it: no token hash, plus what it can do next. */
export interface PreviewSessionView {
  id: string;
  blogId: string;
  contentSnapshotId: string;
  baseDesignRevisionId: string;
  sequence: number;
  files: Readonly<Record<string, string>>;
  currentRoute: string;
  unsaved: boolean;
  canUndo: boolean;
  canRedo: boolean;
  /** Set while the design agent edits the session. */
  generationId: string | null;
  expiresAt: string;
}

export interface PreviewServiceOptions {
  designs: DesignStore;
  drafts: DraftPointer;
  sessions: PreviewSessionStore;
  content: ContentProvider;
  renderer: Renderer;
  /** The blog's public origin, for canonical URLs in previews. */
  siteUrl: (blogId: string) => string;
  /** The design a blog without a draft starts from, e.g. the bundled default. */
  defaultDesign: () => Promise<DesignWorkspace>;
  /** The Studio's origin: the only one the preview runtime talks to. */
  studioOrigin: string;
  search?: PreviewSearchCache;
  /** How long a session and its preview URLs stay valid. */
  sessionTtlMs?: number;
  /** Accepted states kept besides the current one. */
  recentStates?: number;
  now?: () => Date;
}

export interface PreviewService {
  open(input: {
    userId: string;
    blogId: string;
  }): Promise<{ token: string; session: PreviewSessionView }>;
  get(sessionId: string, userId: string): Promise<PreviewSessionView>;
  apply(
    sessionId: string,
    userId: string,
    input: ApplyChangesInput,
  ): Promise<{ result: TransactionResult; session: PreviewSessionView }>;
  navigate(sessionId: string, userId: string, path: string): Promise<PreviewSessionView>;
  save(
    sessionId: string,
    userId: string,
    input: {
      expectedSequence: number;
      source?: DesignRevisionSource;
      prompt?: string | null;
      /** Refuse with `content-changed` when the blog's current content is not the session's. */
      checkContent?: boolean;
    },
  ): Promise<{ revision: DesignRevision; session: PreviewSessionView }>;
  /** Drops the edits that are not saved: the session shows its base revision again. */
  discard(sessionId: string, userId: string): Promise<PreviewSessionView>;
  /**
   * Reserves the session for one design agent run (ADR-022), starting from its committed
   * design: edits that are not saved must be discarded first (`discard: true`).
   */
  beginGeneration(
    sessionId: string,
    userId: string,
    generationId: string,
    options?: { discard?: boolean },
  ): Promise<{ session: PreviewSessionView; content: ContentSnapshot; state: WorkspaceState }>;
  /**
   * The state a held session is in, for the process that runs the generation (which may not be
   * the one that began it): the generation id is the capability.
   */
  resumeGeneration(
    sessionId: string,
    generationId: string,
  ): Promise<{ session: PreviewSessionView; content: ContentSnapshot; state: WorkspaceState }>;
  /**
   * A workspace transaction by the agent holding the session. It may not add words the writer did
   * not write, other than words in `request`, the writer's request (ADR-035).
   */
  applyGeneration(
    sessionId: string,
    generationId: string,
    input: ApplyChangesInput,
    request: string,
  ): Promise<TransactionResult>;
  /** Checks the session's current design as a transaction would. */
  validateGeneration(sessionId: string, generationId: string): Promise<Diagnostic[]>;
  /**
   * Ends the agent's hold. With `commit`, first saves the design as an `ai` revision with the
   * prompt, after checking that the draft and the content are still the ones the run started
   * from. Whatever happens, the hold ends and the agent's last accepted design stays in the
   * session, so the writer can still accept or discard it.
   */
  endGeneration(
    sessionId: string,
    generationId: string,
    commit: { prompt: string } | null,
  ): Promise<{ revision: DesignRevision; changed: boolean; session: PreviewSessionView }>;
  undo(
    sessionId: string,
    userId: string,
    options?: { discard?: boolean },
  ): Promise<PreviewSessionView>;
  redo(
    sessionId: string,
    userId: string,
    options?: { discard?: boolean },
  ): Promise<PreviewSessionView>;
  /** Commits an earlier revision's files as a new revision; nothing is published. */
  restore(
    sessionId: string,
    userId: string,
    revisionId: string,
    options?: { discard?: boolean },
  ): Promise<{ revision: DesignRevision; session: PreviewSessionView }>;
  history(
    sessionId: string,
    userId: string,
    options?: { limit?: number },
  ): Promise<DesignRevision[]>;
  /** What a revision changed relative to its parent. */
  diff(sessionId: string, userId: string, revisionId: string): Promise<FileDiff[]>;
  /**
   * The files a revision changed, as its parent had them and as it has them: what the Studio
   * reads a change summary from (ADR-041). The manifest and the stylesheets always come along,
   * since a value may read a token that another of them sets.
   */
  revisionFiles(sessionId: string, userId: string, revisionId: string): Promise<RevisionFiles>;
  /**
   * Checks CSS the design agent is still writing (ADR-034) with the design CSS policy, for the
   * Studio to show in the preview frame before the change lands. Returns the canonical text, or
   * null when it does not pass; nothing is stored.
   */
  checkStyleDraft(sessionId: string, userId: string, css: string): Promise<{ css: string | null }>;
  /** The readability report of the session's current design (ADR-040), at its sequence. */
  readability(sessionId: string, userId: string): Promise<ReadabilityReport & { sequence: number }>;
  /** The posts to lay out in the Studio to see whether they fit the design (ADR-042). */
  postsToCheck(sessionId: string, userId: string): Promise<PostToCheck[]>;
  close(sessionId: string, userId: string): Promise<void>;
  /** Serves `path` (a site path, e.g. `/blog/x/`) of a preview, for `basePath` = `/s/<token>/<seq>`. */
  resolve(input: {
    token: string;
    sequence: number;
    path: string;
    basePath: string;
  }): Promise<PreviewResponse>;
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** The session for the Studio; `canUndo` needs the base revision and is set by `viewOf`. */
function view(session: PreviewSession): PreviewSessionView {
  return {
    id: session.id,
    blogId: session.blogId,
    contentSnapshotId: session.contentSnapshotId,
    baseDesignRevisionId: session.baseDesignRevisionId,
    sequence: session.state.sequence,
    files: session.state.workspace.files,
    currentRoute: session.currentRoute,
    unsaved: session.state.hash !== session.baseWorkspaceHash,
    canUndo: false,
    canRedo: session.redo.length > 0,
    generationId: session.generationId,
    expiresAt: session.expiresAt,
  };
}

/**
 * Live preview for the Studio. Only the route being looked at is rendered, on request, with the
 * same renderer as publishing; nothing rebuilds the site, the content or the search index.
 */
export function createPreviewService(options: PreviewServiceOptions): PreviewService {
  const now = options.now ?? (() => new Date());
  const ttl = options.sessionTtlMs ?? 2 * 60 * 60 * 1000;
  const keep = options.recentStates ?? 4;
  const { designs, drafts, sessions, renderer } = options;
  const runtime = previewRuntimeScript(options.studioOrigin);

  /** One operation per session at a time in this process; the store's version covers the rest. */
  const locks = new Map<string, Promise<unknown>>();
  /**
   * Runs one change of a session at a time in this process. Another process (the worker running
   * a generation, another web instance) can still store first: the store's compare-and-swap
   * refuses the stale write, and the change runs again on the session as it is now.
   */
  const locked = <T>(id: string, work: () => Promise<T>): Promise<T> => {
    const attempt = async (): Promise<T> => {
      for (let tries = 1; ; tries += 1) {
        try {
          return await work();
        } catch (cause) {
          if (!(cause instanceof StaleSessionError)) throw cause;
          if (tries >= 5) throw new PreviewError('conflict', 'The session changed; read it again');
        }
      }
    };
    const run = (locks.get(id) ?? Promise.resolve()).then(attempt, attempt);
    const settled = run.catch(() => undefined);
    locks.set(id, settled);
    void settled.then(() => {
      if (locks.get(id) === settled) locks.delete(id);
    });
    return run;
  };

  const contents = new Map<string, ContentSnapshot>();
  const contentOf = async (blogId: string, snapshotId: string): Promise<ContentSnapshot> => {
    const cached = contents.get(snapshotId);
    if (cached) return cached;
    const content = await options.content.get(blogId, snapshotId);
    if (!content) throw new PreviewError('not-found', 'The content snapshot is gone');
    contents.set(snapshotId, content);
    while (contents.size > 8) contents.delete(contents.keys().next().value ?? '');
    return content;
  };

  /** Serves one path of one state of a session: pages, the design CSS, platform assets, search. */
  const serve = async (
    session: PreviewSession,
    state: WorkspaceState,
    path: string,
    basePath: string,
  ): Promise<PreviewResponse> => {
    const content = await contentOf(session.blogId, session.contentSnapshotId);

    if (path === PREVIEW_RUNTIME_PATH)
      return {
        kind: 'asset',
        contentType: 'text/javascript; charset=utf-8',
        body: runtime,
        immutable: false,
      };
    if (path === PLATFORM_CSS_PATH)
      return {
        kind: 'asset',
        contentType: 'text/css; charset=utf-8',
        body: `${PLATFORM_CSS}\n`,
        immutable: false,
      };
    if (path === SYNTAX_CSS_PATH)
      return {
        kind: 'asset',
        contentType: 'text/css; charset=utf-8',
        body: `${content.syntaxCss}\n`,
        immutable: false,
      };
    if (path.startsWith('/assets/')) {
      const compiled = await renderer.compile(state.workspace);
      if (compiled.design?.cssPath === path)
        return {
          kind: 'asset',
          contentType: 'text/css; charset=utf-8',
          body: `${compiled.design.css}\n`,
          immutable: true,
        };
      return { kind: 'not-found' };
    }
    if (path.startsWith('/pagefind/')) {
      const body = options.search
        ? await options.search.read(content, path.slice('/pagefind/'.length))
        : null;
      if (!body) return { kind: 'not-found' };
      const type = path.endsWith('.js')
        ? 'text/javascript; charset=utf-8'
        : path.endsWith('.css')
          ? 'text/css; charset=utf-8'
          : path.endsWith('.json')
            ? 'application/json'
            : 'application/octet-stream';
      return { kind: 'asset', contentType: type, body, immutable: true };
    }

    const manifest = renderer.routes(content);
    const found = findRoute(manifest, path);
    const route = found ?? manifest.routes.find((item) => item.kind === 'not-found');
    if (!route) return { kind: 'not-found' };
    try {
      const page = await renderer.renderPage({
        content,
        design: state.workspace,
        route,
        siteUrl: options.siteUrl(session.blogId),
        mode: 'preview',
        basePath: `${basePath}/`,
      });
      return {
        kind: 'page',
        status: found ? 200 : 404,
        html: page.html,
        diagnostics: page.diagnostics,
      };
    } catch (cause) {
      if (cause instanceof DiagnosticError)
        return { kind: 'error', diagnostics: cause.diagnostics };
      throw cause;
    }
  };

  const load = async (sessionId: string, userId: string): Promise<PreviewSession> => {
    const session = await sessions.get(sessionId);
    if (!session || session.userId !== userId || Date.parse(session.expiresAt) <= now().getTime())
      throw new PreviewError('not-found', 'No such preview session');
    return session;
  };

  const store = async (session: PreviewSession, next: Omit<PreviewSession, 'version'>) => {
    const updated = { ...next, version: session.version + 1 };
    if (!(await sessions.update(updated, session.version))) throw new StaleSessionError();
    return updated;
  };

  const viewOf = async (session: PreviewSession): Promise<PreviewSessionView> => {
    const result = view(session);
    if (result.unsaved) return { ...result, canUndo: false };
    const base = await designs.getRevision(session.baseDesignRevisionId);
    return { ...result, canUndo: Boolean(base?.parentId) };
  };

  /** Moves the session to a new accepted workspace, keeping the old one for loading pages. */
  const advance = (
    session: PreviewSession,
    workspace: WorkspaceState,
  ): Pick<PreviewSession, 'state' | 'recent'> => ({
    state: workspace,
    recent: [...session.recent, session.state].slice(-keep),
  });

  const revisionWorkspace = async (revision: DesignRevision): Promise<DesignWorkspace> => {
    const workspace = await designs.getWorkspace(revision.workspaceHash);
    if (!workspace) throw new PreviewError('not-found', 'The revision’s files are missing');
    return workspace;
  };

  /** A revision of the session's blog, with the files of its parent; none for the first one. */
  const versionsOf = async (sessionId: string, userId: string, revisionId: string) => {
    const session = await load(sessionId, userId);
    const revision = await designs.getRevision(revisionId);
    if (revision?.blogId !== session.blogId)
      throw new PreviewError('not-found', 'This blog has no such revision');
    const parent = revision.parentId ? await designs.getRevision(revision.parentId) : null;
    return {
      first: parent === null,
      before: parent ? await revisionWorkspace(parent) : { files: {} },
      after: await revisionWorkspace(revision),
    };
  };

  /** Points the draft at `revision` and the session at its files, as the next sequence. */
  const moveBase = async (
    session: PreviewSession,
    revision: DesignRevision,
    redo: string[],
  ): Promise<PreviewSession> => {
    if (!(await drafts.set(session.blogId, revision.id, session.baseDesignRevisionId)))
      throw new PreviewError(
        'draft-changed',
        'Another session changed the draft; reopen the Studio',
      );
    const workspace = await revisionWorkspace(revision);
    const state: WorkspaceState = {
      sequence: session.state.sequence + 1,
      workspace,
      hash: revision.workspaceHash,
    };
    return store(session, {
      ...session,
      ...advance(session, state),
      baseDesignRevisionId: revision.id,
      baseWorkspaceHash: revision.workspaceHash,
      redo,
    });
  };

  const requireSaved = (session: PreviewSession, discard: boolean | undefined) => {
    if (!discard && session.state.hash !== session.baseWorkspaceHash)
      throw new PreviewError('unsaved-changes', 'Save or discard the edits first');
  };
  const requireIdle = (session: PreviewSession) => {
    if (session.generationId)
      throw new PreviewError('generation-running', 'The design agent is editing this design');
  };
  /** The session held by `generationId`, without a user check: the id is the capability. */
  const held = async (sessionId: string, generationId: string): Promise<PreviewSession> => {
    const session = await sessions.get(sessionId);
    if (!session || Date.parse(session.expiresAt) <= now().getTime())
      throw new PreviewError('not-found', 'No such preview session');
    if (session.generationId !== generationId)
      throw new PreviewError('conflict', 'The design agent no longer holds this session');
    return session;
  };

  /**
   * Saves the session's current design as a revision on top of its base and moves the draft
   * pointer with a compare-and-swap. Returns the session fields to store.
   */
  const commit = async (
    session: PreviewSession,
    input: { source: DesignRevisionSource; prompt: string | null; checkContent: boolean },
  ): Promise<{ revision: DesignRevision; next: Omit<PreviewSession, 'version'> }> => {
    const base = await designs.getRevision(session.baseDesignRevisionId);
    if (!base) throw new PreviewError('not-found', 'The base revision is gone');
    if (
      input.checkContent &&
      (await options.content.current(session.blogId)).id !== session.contentSnapshotId
    )
      throw new PreviewError(
        'content-changed',
        'The blog’s content changed while this design was made; review it and save again',
      );
    const revision = await saveDesignRevision(designs, {
      blogId: session.blogId,
      parentId: base.id,
      engineVersion: ENGINE_VERSION,
      source: input.source,
      prompt: input.prompt,
      workspace: session.state.workspace,
    });
    if (!(await drafts.set(session.blogId, revision.id, base.id)))
      throw new PreviewError(
        'draft-changed',
        'Another session changed the draft; reopen the Studio',
      );
    return {
      revision,
      next: {
        ...session,
        baseDesignRevisionId: revision.id,
        baseWorkspaceHash: revision.workspaceHash,
        redo: [],
      },
    };
  };

  const service: PreviewService = {
    async open({ userId, blogId }) {
      const content = await options.content.current(blogId);
      contents.set(content.id, content);
      let revisionId = await drafts.get(blogId);
      let revision = revisionId ? await designs.getRevision(revisionId) : null;
      if (!revision) {
        revision = await saveDesignRevision(designs, {
          blogId,
          parentId: null,
          engineVersion: ENGINE_VERSION,
          source: 'system',
          prompt: null,
          workspace: await options.defaultDesign(),
        });
        if (!(await drafts.set(blogId, revision.id, revisionId))) {
          revisionId = await drafts.get(blogId);
          revision = revisionId ? await designs.getRevision(revisionId) : null;
          if (!revision) throw new PreviewError('draft-changed', 'The draft changed while opening');
        }
      }
      const workspace = await revisionWorkspace(revision);
      const token = randomBytes(32).toString('base64url');
      const session: PreviewSession = {
        id: randomUUID(),
        blogId,
        userId,
        contentSnapshotId: content.id,
        baseDesignRevisionId: revision.id,
        baseWorkspaceHash: revision.workspaceHash,
        state: initialWorkspaceState(workspace),
        recent: [],
        currentRoute: '/',
        tokenHash: hashToken(token),
        expiresAt: new Date(now().getTime() + ttl).toISOString(),
        redo: [],
        generationId: null,
        version: 0,
      };
      await sessions.create(session);
      return { token, session: await viewOf(session) };
    },

    async get(sessionId, userId) {
      return viewOf(await load(sessionId, userId));
    },

    apply(sessionId, userId, input) {
      return locked(sessionId, async () => {
        const session = await load(sessionId, userId);
        requireIdle(session);
        const result = await applyTransaction({
          state: session.state,
          input,
          renderer,
          content: await contentOf(session.blogId, session.contentSnapshotId),
          siteUrl: options.siteUrl(session.blogId),
        });
        if (!result.ok) return { result, session: await viewOf(session) };
        const updated = await store(session, { ...session, ...advance(session, result.state) });
        return { result, session: await viewOf(updated) };
      });
    },

    navigate(sessionId, userId, path) {
      return locked(sessionId, async () => {
        const session = await load(sessionId, userId);
        const content = await contentOf(session.blogId, session.contentSnapshotId);
        const route = findRoute(renderer.routes(content), path.split(/[?#]/u)[0] ?? '');
        if (!route) throw new PreviewError('invalid-route', `${path} is not a page of this blog`);
        if (route.path === session.currentRoute) return viewOf(session);
        return viewOf(await store(session, { ...session, currentRoute: route.path }));
      });
    },

    save(sessionId, userId, input) {
      return locked(sessionId, async () => {
        const session = await load(sessionId, userId);
        requireIdle(session);
        if (input.expectedSequence !== session.state.sequence)
          throw new PreviewError('conflict', 'The workspace changed since it was read');
        if (session.state.hash === session.baseWorkspaceHash) {
          const base = await designs.getRevision(session.baseDesignRevisionId);
          if (!base) throw new PreviewError('not-found', 'The base revision is gone');
          return { revision: base, session: await viewOf(session) };
        }
        const { revision, next } = await commit(session, {
          source: input.source ?? 'manual',
          prompt: input.prompt ?? null,
          checkContent: input.checkContent ?? false,
        });
        return { revision, session: await viewOf(await store(session, next)) };
      });
    },

    discard(sessionId, userId) {
      return locked(sessionId, async () => {
        const session = await load(sessionId, userId);
        requireIdle(session);
        if (session.state.hash === session.baseWorkspaceHash) return viewOf(session);
        const base = await designs.getRevision(session.baseDesignRevisionId);
        if (!base) throw new PreviewError('not-found', 'The base revision is gone');
        const state: WorkspaceState = {
          sequence: session.state.sequence + 1,
          workspace: await revisionWorkspace(base),
          hash: base.workspaceHash,
        };
        return viewOf(await store(session, { ...session, ...advance(session, state) }));
      });
    },

    beginGeneration(sessionId, userId, generationId, { discard } = {}) {
      return locked(sessionId, async () => {
        const session = await load(sessionId, userId);
        requireIdle(session);
        requireSaved(session, discard);
        let next: Omit<PreviewSession, 'version'> = { ...session, generationId };
        if (session.state.hash !== session.baseWorkspaceHash) {
          const base = await designs.getRevision(session.baseDesignRevisionId);
          if (!base) throw new PreviewError('not-found', 'The base revision is gone');
          next = {
            ...next,
            ...advance(session, {
              sequence: session.state.sequence + 1,
              workspace: await revisionWorkspace(base),
              hash: base.workspaceHash,
            }),
          };
        }
        const updated = await store(session, next);
        return {
          session: await viewOf(updated),
          content: await contentOf(updated.blogId, updated.contentSnapshotId),
          state: updated.state,
        };
      });
    },

    async resumeGeneration(sessionId, generationId) {
      const session = await held(sessionId, generationId);
      return {
        session: await viewOf(session),
        content: await contentOf(session.blogId, session.contentSnapshotId),
        state: session.state,
      };
    },

    applyGeneration(sessionId, generationId, input, request) {
      return locked(sessionId, async () => {
        const session = await held(sessionId, generationId);
        const content = await contentOf(session.blogId, session.contentSnapshotId);
        const result = await applyTransaction({
          state: session.state,
          input,
          renderer,
          content,
          siteUrl: options.siteUrl(session.blogId),
          writerText: { request },
          readability: { language: content.site.language },
        });
        if (result.ok) await store(session, { ...session, ...advance(session, result.state) });
        return result;
      });
    },

    async validateGeneration(sessionId, generationId) {
      const session = await held(sessionId, generationId);
      return checkDesign({
        workspace: session.state.workspace,
        renderer,
        content: await contentOf(session.blogId, session.contentSnapshotId),
        siteUrl: options.siteUrl(session.blogId),
      });
    },

    endGeneration(sessionId, generationId, request) {
      return locked(sessionId, async () => {
        const session = await held(sessionId, generationId);
        const base = await designs.getRevision(session.baseDesignRevisionId);
        if (!base) throw new PreviewError('not-found', 'The base revision is gone');
        const changed = session.state.hash !== session.baseWorkspaceHash;
        let next: Omit<PreviewSession, 'version'> = { ...session, generationId: null };
        let revision = base;
        let failure: Error | null = null;
        if (request && changed) {
          try {
            ({ revision, next } = await commit(session, {
              source: 'ai',
              prompt: request.prompt,
              checkContent: true,
            }));
            next = { ...next, generationId: null };
          } catch (cause) {
            failure = cause instanceof Error ? cause : new Error(String(cause));
          }
        }
        const updated = await store(session, next);
        if (failure) throw failure;
        return { revision, changed: Boolean(request) && changed, session: await viewOf(updated) };
      });
    },

    undo(sessionId, userId, { discard } = {}) {
      return locked(sessionId, async () => {
        const session = await load(sessionId, userId);
        requireIdle(session);
        requireSaved(session, discard);
        const base = await designs.getRevision(session.baseDesignRevisionId);
        const parent = base?.parentId ? await designs.getRevision(base.parentId) : null;
        if (!base || !parent) throw new PreviewError('nothing-to-undo', 'This is the first design');
        return viewOf(await moveBase(session, parent, [...session.redo, base.id]));
      });
    },

    redo(sessionId, userId, { discard } = {}) {
      return locked(sessionId, async () => {
        const session = await load(sessionId, userId);
        requireIdle(session);
        requireSaved(session, discard);
        const next = session.redo.at(-1);
        const revision = next ? await designs.getRevision(next) : null;
        if (!revision) throw new PreviewError('nothing-to-redo', 'Nothing to redo');
        return viewOf(await moveBase(session, revision, session.redo.slice(0, -1)));
      });
    },

    restore(sessionId, userId, revisionId, { discard } = {}) {
      return locked(sessionId, async () => {
        const session = await load(sessionId, userId);
        requireIdle(session);
        requireSaved(session, discard);
        const old = await designs.getRevision(revisionId);
        if (old?.blogId !== session.blogId)
          throw new PreviewError('not-found', 'This blog has no such revision');
        const revision = await saveDesignRevision(designs, {
          blogId: session.blogId,
          parentId: session.baseDesignRevisionId,
          engineVersion: ENGINE_VERSION,
          source: 'manual',
          prompt: null,
          workspace: await revisionWorkspace(old),
        });
        const updated = await moveBase(session, revision, []);
        return { revision, session: await viewOf(updated) };
      });
    },

    async history(sessionId, userId, { limit } = {}) {
      const session = await load(sessionId, userId);
      return designs.listRevisions(session.blogId, { limit });
    },

    async readability(sessionId, userId) {
      const session = await load(sessionId, userId);
      const content = await contentOf(session.blogId, session.contentSnapshotId);
      return {
        sequence: session.state.sequence,
        ...(await renderer.readability(session.state.workspace, content.site.language)),
      };
    },

    async postsToCheck(sessionId, userId) {
      const session = await load(sessionId, userId);
      return postsToCheck(await contentOf(session.blogId, session.contentSnapshotId));
    },

    async checkStyleDraft(sessionId, userId, css) {
      await load(sessionId, userId);
      if (css.length > MAX_STYLE_DRAFT_LENGTH) return { css: null };
      if (css.trim() === '') return { css: '' };
      return { css: (await renderer.checkStylesheet(css)).css };
    },

    async diff(sessionId, userId, revisionId) {
      const { before, after } = await versionsOf(sessionId, userId, revisionId);
      return diffWorkspaces(before, after);
    },

    async revisionFiles(sessionId, userId, revisionId) {
      const { before, after, first } = await versionsOf(sessionId, userId, revisionId);
      const changed = (files: Readonly<Record<string, string>>) =>
        Object.fromEntries(
          Object.entries(files).filter(
            ([path]) =>
              path === 'manifest.json' ||
              path.endsWith('.css') ||
              before.files[path] !== after.files[path],
          ),
        );
      return { first, before: changed(before.files), after: changed(after.files) };
    },

    async close(sessionId, userId) {
      await load(sessionId, userId);
      await sessions.delete(sessionId);
    },

    async resolve({ token, sequence, path, basePath }) {
      const session = await sessions.findByTokenHash(hashToken(token));
      if (!session || Date.parse(session.expiresAt) <= now().getTime())
        return { kind: 'not-found' };
      const state =
        session.state.sequence === sequence
          ? session.state
          : session.recent.find((item) => item.sequence === sequence);
      if (!state) {
        if (sequence < session.state.sequence)
          return { kind: 'gone', sequence: session.state.sequence };
        return { kind: 'not-found' };
      }
      return serve(session, state, path, basePath);
    },
  };
  return service;
}

/** Sessions in memory, for one process: development, tests and single-instance hosting. */
export function createMemoryPreviewSessionStore(): PreviewSessionStore {
  const byId = new Map<string, PreviewSession>();
  return {
    create(session) {
      byId.set(session.id, structuredClone(session));
      return Promise.resolve();
    },
    get(id) {
      const session = byId.get(id);
      return Promise.resolve(session ? structuredClone(session) : null);
    },
    findByTokenHash(tokenHash) {
      for (const session of byId.values())
        if (session.tokenHash === tokenHash) return Promise.resolve(structuredClone(session));
      return Promise.resolve(null);
    },
    update(session, expectedVersion) {
      const stored = byId.get(session.id);
      if (stored?.version !== expectedVersion) return Promise.resolve(false);
      byId.set(session.id, structuredClone(session));
      return Promise.resolve(true);
    },
    delete(id) {
      byId.delete(id);
      return Promise.resolve();
    },
  };
}

export function createMemoryDraftPointer(): DraftPointer {
  const drafts = new Map<string, string>();
  return {
    get: (blogId) => Promise.resolve(drafts.get(blogId) ?? null),
    set(blogId, revisionId, expected) {
      if ((drafts.get(blogId) ?? null) !== expected) return Promise.resolve(false);
      drafts.set(blogId, revisionId);
      return Promise.resolve(true);
    },
  };
}
