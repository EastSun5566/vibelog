import type { PreviewFrameMessage } from '@vibelog/engine';

/**
 * Reads a message from the preview frame, or returns null. Only the frame itself is trusted as a
 * sender: the sandboxed frame has an opaque origin ("null"), so the check is on the source
 * window, and every field is validated because the frame shows untrusted design output.
 */
export function readFrameMessage(
  event: { source: unknown; origin: string; data: unknown },
  frame: unknown,
): PreviewFrameMessage | null {
  if (!frame || event.source !== frame || event.origin !== 'null') return null;
  const data = event.data;
  if (typeof data !== 'object' || data === null) return null;
  const message = data as Record<string, unknown>;
  if (message.type === 'vibe:page') {
    const { path, title, sequence } = message;
    if (
      typeof path !== 'string' ||
      !path.startsWith('/') ||
      path.startsWith('//') ||
      path.length > 2048 ||
      typeof title !== 'string' ||
      title.length > 500 ||
      typeof sequence !== 'number' ||
      !Number.isSafeInteger(sequence)
    )
      return null;
    return { type: 'vibe:page', path, title, sequence };
  }
  if (message.type === 'vibe:scroll') {
    const { y } = message;
    if (typeof y !== 'number' || !Number.isFinite(y) || y < 0 || y > 10_000_000) return null;
    return { type: 'vibe:scroll', y };
  }
  return null;
}

/** The route part of a preview path: no query or fragment. */
export function routeOf(path: string): string {
  return path.split(/[?#]/u)[0] ?? '/';
}
