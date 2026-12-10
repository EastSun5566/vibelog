import { randomUUID } from 'node:crypto';
import { DiagnosticError, hasErrors } from '../shared/diagnostics.js';
import { checkWorkspace, workspaceHash, type DesignWorkspace } from './workspace.js';

export type DesignRevisionSource = 'system' | 'ai' | 'manual' | 'agent';

/**
 * An immutable design version. Its files live in a content-addressed workspace, so revisions
 * that end up with the same files share one stored copy.
 */
export interface DesignRevision {
  id: string;
  blogId: string;
  /** The revision this one was edited from; null for a blog's first design. */
  parentId: string | null;
  /** `workspaceHash` of the files. */
  workspaceHash: string;
  /** `ENGINE_VERSION` the design was checked against. */
  engineVersion: string;
  source: DesignRevisionSource;
  /** What the writer asked for, when an AI or agent made the revision. */
  prompt: string | null;
  createdAt: string;
}

export type NewDesignRevision = Omit<DesignRevision, 'id' | 'createdAt'>;

/**
 * Where designs are kept. There is no update or delete: revisions and workspaces are immutable,
 * and what a blog's draft points at is the application's concern.
 */
export interface DesignStore {
  /** Stores a workspace under its hash; storing the same files again is a no-op. */
  putWorkspace(workspace: DesignWorkspace): Promise<string>;
  getWorkspace(hash: string): Promise<DesignWorkspace | null>;
  /**
   * Records a revision. Rejects one whose workspace is not stored, or whose parent does not
   * exist or belongs to another blog.
   */
  createRevision(revision: NewDesignRevision): Promise<DesignRevision>;
  getRevision(id: string): Promise<DesignRevision | null>;
  /** Newest first. */
  listRevisions(blogId: string, options?: { limit?: number }): Promise<DesignRevision[]>;
}

/** A blog's history is short and paged; this bounds one page. */
export const MAX_REVISION_PAGE = 100;

export class DesignStoreError extends Error {
  constructor(
    readonly code: 'workspace-missing' | 'parent-missing' | 'parent-other-blog',
    message: string,
  ) {
    super(message);
    this.name = 'DesignStoreError';
  }
}

/**
 * Saves an accepted workspace as a new revision. The workspace is checked again (paths, limits,
 * manifest), so nothing that bypassed a transaction is stored; templates and CSS were checked by
 * the transaction that produced it.
 */
export async function saveDesignRevision(
  store: DesignStore,
  input: Omit<NewDesignRevision, 'workspaceHash'> & { workspace: DesignWorkspace },
): Promise<DesignRevision> {
  const { workspace, ...revision } = input;
  const { diagnostics } = checkWorkspace(workspace);
  if (hasErrors(diagnostics)) throw new DiagnosticError(diagnostics);
  const hash = await store.putWorkspace(workspace);
  return store.createRevision({ ...revision, workspaceHash: hash });
}

/** A store in memory, with the same rules as the database one: for tests and local tools. */
export function createMemoryDesignStore(
  options: { now?: () => Date; id?: () => string } = {},
): DesignStore {
  const now = options.now ?? (() => new Date());
  const id = options.id ?? randomUUID;
  const workspaces = new Map<string, DesignWorkspace>();
  const revisions = new Map<string, DesignRevision>();
  const order: string[] = [];
  const copy = (workspace: DesignWorkspace): DesignWorkspace => ({
    files: Object.freeze({ ...workspace.files }),
  });

  return {
    putWorkspace(workspace) {
      const hash = workspaceHash(workspace);
      if (!workspaces.has(hash)) workspaces.set(hash, copy(workspace));
      return Promise.resolve(hash);
    },
    getWorkspace(hash) {
      const workspace = workspaces.get(hash);
      return Promise.resolve(workspace ? copy(workspace) : null);
    },
    createRevision(revision) {
      if (!workspaces.has(revision.workspaceHash))
        return Promise.reject(
          new DesignStoreError('workspace-missing', 'Store the workspace before the revision'),
        );
      if (revision.parentId !== null) {
        const parent = revisions.get(revision.parentId);
        if (!parent)
          return Promise.reject(new DesignStoreError('parent-missing', 'Unknown parent revision'));
        if (parent.blogId !== revision.blogId)
          return Promise.reject(
            new DesignStoreError('parent-other-blog', 'The parent belongs to another blog'),
          );
      }
      const stored: DesignRevision = Object.freeze({
        ...revision,
        id: id(),
        createdAt: now().toISOString(),
      });
      revisions.set(stored.id, stored);
      order.push(stored.id);
      return Promise.resolve(stored);
    },
    getRevision(revisionId) {
      return Promise.resolve(revisions.get(revisionId) ?? null);
    },
    listRevisions(blogId, { limit = 20 } = {}) {
      const page = Math.max(1, Math.min(limit, MAX_REVISION_PAGE));
      const result: DesignRevision[] = [];
      for (let index = order.length - 1; index >= 0 && result.length < page; index--) {
        const revision = revisions.get(order[index] ?? '');
        if (revision?.blogId === blogId) result.push(revision);
      }
      return Promise.resolve(result);
    },
  };
}
