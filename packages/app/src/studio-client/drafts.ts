import type { DiffLine, GenerationEvent } from '@vibelog/core';

type FileDeltaEvent = Extract<GenerationEvent, { type: 'file.delta' }>;
type ChangePiece = FileDeltaEvent['pieces'][number];

/** A file change the AI is still writing: shown in the AI panel, never applied (ADR-030). */
export interface ChangeDraft {
  key: string;
  toolCallId: string;
  path: string;
  op: ChangePiece['op'];
  content?: string;
  oldText?: string;
  newText?: string;
}

/** The drafts after one `file.delta`: each field is cut at `offset`, then `text` follows. */
export function applyFileDelta(drafts: ChangeDraft[], event: FileDeltaEvent): ChangeDraft[] {
  // Events written before `pieces` (a run in flight across a deploy, replayed) are skipped.
  const pieces: unknown = event.pieces;
  if (!Array.isArray(pieces)) return drafts;
  let next = drafts;
  for (const piece of pieces as FileDeltaEvent['pieces']) {
    const key = `${event.toolCallId}:${String(piece.change)}`;
    const found = next.find((draft) => draft.key === key);
    const draft: ChangeDraft = found ?? {
      key,
      toolCallId: event.toolCallId,
      path: piece.path,
      op: piece.op,
    };
    const changed = {
      ...draft,
      [piece.field]: (draft[piece.field] ?? '').slice(0, piece.offset) + piece.text,
    };
    next = found ? next.map((item) => (item === found ? changed : item)) : [...next, changed];
  }
  return next;
}

/** Line pairs compared at most; beyond it the written lines are shown as added. */
const MAX_COMPARISONS = 1_000_000;
const CONTEXT = 3;

const split = (text: string) => (text === '' ? [] : text.replace(/\n$/u, '').split('\n'));

/**
 * A line diff. Added lines come before removed ones: while a file is being written, an old line
 * the AI has not reached yet is not shown as removed.
 */
function diff(before: string[], after: string[]): DiffLine[] {
  if (before.length * after.length > MAX_COMPARISONS)
    return after.map((text) => ({ kind: 'added', text }));
  const width = after.length + 1;
  const table = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--)
    for (let j = after.length - 1; j >= 0; j--)
      table[i * width + j] =
        before[i] === after[j]
          ? (table[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0);
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      lines.push({ kind: 'context', text: before[i] ?? '' });
      i += 1;
      j += 1;
    } else if (
      i < before.length &&
      (j === after.length || (table[(i + 1) * width + j] ?? 0) > (table[i * width + j + 1] ?? 0))
    ) {
      lines.push({ kind: 'removed', text: before[i] ?? '' });
      i += 1;
    } else {
      lines.push({ kind: 'added', text: after[j] ?? '' });
      j += 1;
    }
  }
  return lines;
}

/** Keeps the lines near a change; a `…` line marks skipped ones. */
function trim(all: DiffLine[]): DiffLine[] {
  const keep = all.map(() => false);
  all.forEach((line, index) => {
    if (line.kind === 'context') return;
    for (let k = Math.max(0, index - CONTEXT); k <= Math.min(all.length - 1, index + CONTEXT); k++)
      keep[k] = true;
  });
  const result: DiffLine[] = [];
  let skipped = false;
  all.forEach((line, index) => {
    if (keep[index]) {
      if (skipped && result.length) result.push({ kind: 'context', text: '…' });
      skipped = false;
      result.push(line);
    } else skipped = true;
  });
  return result;
}

/**
 * What a draft changes so far, against the session's files. A file being written is compared
 * with as much of the old file as it has reached: the old lines after the last written one are
 * not shown as removed, since the AI may still write them.
 */
export function draftLines(
  draft: ChangeDraft,
  files: Readonly<Record<string, string>>,
): DiffLine[] {
  if (draft.op === 'replace')
    return [
      ...split(draft.oldText ?? '').map((text) => ({ kind: 'removed' as const, text })),
      ...split(draft.newText ?? '').map((text) => ({ kind: 'added' as const, text })),
    ];
  const written = split(draft.content ?? '');
  const old = files[draft.path];
  if (old === undefined) return written.map((text) => ({ kind: 'added', text }));
  const lines = diff(split(old), written);
  while (lines.at(-1)?.kind === 'removed') lines.pop();
  return trim(lines);
}
