import type { FitMeasurement, PickedKind, PreviewFrameMessage } from '@vibelog/core';

/**
 * `PICK_LIMITS` and `PICKED_KINDS` of the preview runtime in core, which the client bundle cannot
 * import (the package's main entry is for Node). A test keeps them equal.
 */
export const PICK_LIMITS = {
  target: 512,
  text: 80,
  selectors: 2000,
  selector: 1024,
  highlights: 100,
} as const;
export const PICKED_KINDS: readonly PickedKind[] = [
  'code',
  'image',
  'title',
  'post-heading',
  'heading',
  'link',
  'post-text',
  'header',
  'footer',
  'nav',
  'other',
];

/** One line of text from the frame: no control or format characters, at most `max` long. */
const line = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length <= max * 2
    ? value
        .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim()
        .slice(0, max)
    : null;
const indexes = (value: unknown): number[] | null =>
  Array.isArray(value) &&
  value.length <= PICK_LIMITS.selectors &&
  value.every(
    (item) =>
      typeof item === 'number' &&
      Number.isSafeInteger(item) &&
      item >= 0 &&
      item < PICK_LIMITS.selectors,
  )
    ? (value as number[])
    : null;

/** A length or a count from the frame: finite, not negative, and no larger than a page can be. */
const amount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10_000_000
    ? value
    : null;
const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;

/** The fit of a page (ADR-042), or null when any part of it is not what the runtime sends. */
function readMeasurement(message: Record<string, unknown>): FitMeasurement | null {
  const width = amount(message.width);
  const height = amount(message.height);
  const over = amount(message.over);
  const code = record(message.code);
  const lines = amount(code?.lines);
  const cut = amount(code?.cut);
  if (!width || !height || over === null || lines === null || cut === null || cut > lines)
    return null;
  // It goes in a request to the AI, so only a tag and class names pass.
  const widest =
    typeof message.widest === 'string' && /^[a-z][\w.-]{0,99}$/u.test(message.widest)
      ? message.widest
      : null;
  let contents: FitMeasurement['contents'] = null;
  if (message.contents !== null) {
    const list = record(message.contents);
    const tall = amount(list?.height);
    if (tall === null || typeof list?.before !== 'boolean' || typeof list.sticky !== 'boolean')
      return null;
    contents = { height: tall, before: list.before, sticky: list.sticky };
  }
  let table: FitMeasurement['table'] = null;
  if (message.table !== null) {
    const wide = record(message.table);
    const need = amount(wide?.need);
    const room = amount(wide?.room);
    if (need === null || room === null || need <= room) return null;
    table = { need, room };
  }
  return { width, height, over, widest, contents, table, code: { lines, cut } };
}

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
  if (message.type === 'vibe:picked') {
    const target = line(message.target, PICK_LIMITS.target);
    const label = line(message.label, 60);
    const tag =
      typeof message.tag === 'string' && /^[a-z][a-z0-9-]{0,31}$/u.test(message.tag)
        ? message.tag
        : null;
    const text = line(message.text, PICK_LIMITS.text);
    const kind = PICKED_KINDS.find((item) => item === message.kind);
    if (!target || !label || !tag || text === null || !kind) return null;
    return { type: 'vibe:picked', target, kind, label, tag, text };
  }
  if (message.type === 'vibe:pick-ended') return { type: 'vibe:pick-ended' };
  if (message.type === 'vibe:matched') {
    const { id, found } = message;
    const direct = indexes(message.direct);
    const inherited = indexes(message.inherited);
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof found !== 'boolean')
      return null;
    if (!direct || !inherited) return null;
    return { type: 'vibe:matched', id, found, direct, inherited };
  }
  if (message.type === 'vibe:highlighted') {
    const { id, count } = message;
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) return null;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null;
    return { type: 'vibe:highlighted', id, count };
  }
  if (message.type === 'vibe:unmeasured') {
    const { id } = message;
    return typeof id === 'number' && Number.isSafeInteger(id)
      ? { type: 'vibe:unmeasured', id }
      : null;
  }
  if (message.type === 'vibe:measured') {
    const { id } = message;
    const measured = readMeasurement(message);
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || !measured) return null;
    return { type: 'vibe:measured', id, ...measured };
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
