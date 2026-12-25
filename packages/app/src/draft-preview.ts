import { PreviewError, type PreviewService } from '@vibelog/core';
import type { BlogRecord, V3DraftRecord } from './database.js';

/** Well under the two hours a preview session lives, so a link handed out still works. */
const REUSE_MS = 60 * 60 * 1000;
const MAX_KEPT = 500;

/**
 * The preview address of a blog's draft, for the picture on the dashboard. The dashboard loads
 * after every action, so one session is reused while the draft stays the same.
 */
export function createDraftPreviews(
  service: Pick<PreviewService, 'open'>,
  now: () => number = Date.now,
): (
  blog: Pick<BlogRecord, 'id' | 'userId'>,
  draft: Pick<V3DraftRecord, 'contentSnapshotId' | 'designRevisionId'>,
) => Promise<string | null> {
  const kept = new Map<string, { draft: string; path: string; until: number }>();
  return async (blog, draft) => {
    const key = `${String(draft.contentSnapshotId)}:${String(draft.designRevisionId)}`;
    const known = kept.get(blog.id);
    if (known?.draft === key && known.until > now()) return known.path;
    try {
      const { token, session } = await service.open({ userId: blog.userId, blogId: blog.id });
      const path = `/s/${token}/${String(session.sequence)}/`;
      kept.delete(blog.id);
      kept.set(blog.id, { draft: key, path, until: now() + REUSE_MS });
      const oldest = kept.keys().next().value;
      if (kept.size > MAX_KEPT && oldest !== undefined) kept.delete(oldest);
      return path;
    } catch (error) {
      // A picture is not worth an error page: the card shows without it.
      if (error instanceof PreviewError) return null;
      throw error;
    }
  };
}
