import type { DesignWorkspace } from '../design/workspace.js';

export interface DiffLine {
  kind: 'context' | 'added' | 'removed';
  text: string;
}

export interface FileDiff {
  path: string;
  status: 'added' | 'removed' | 'changed';
  /** Changed lines with up to three lines of context; a `…` context line marks skipped lines. */
  lines: DiffLine[];
}

/** Line pairs compared at most; beyond it a change is shown as all lines removed and added. */
const MAX_COMPARISONS = 4_000_000;
const CONTEXT = 3;

function lineDiff(before: string[], after: string[]): DiffLine[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start])
    start += 1;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1;
    endAfter -= 1;
  }
  const left = before.slice(start, endBefore);
  const right = after.slice(start, endAfter);
  const middle: DiffLine[] = [];
  if (left.length * right.length > MAX_COMPARISONS) {
    middle.push(...left.map((text) => ({ kind: 'removed' as const, text })));
    middle.push(...right.map((text) => ({ kind: 'added' as const, text })));
  } else {
    // Longest common subsequence, then walk it.
    const width = right.length + 1;
    const table = new Uint32Array((left.length + 1) * width);
    for (let i = left.length - 1; i >= 0; i--)
      for (let j = right.length - 1; j >= 0; j--)
        table[i * width + j] =
          left[i] === right[j]
            ? (table[(i + 1) * width + j + 1] ?? 0) + 1
            : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0);
    let i = 0;
    let j = 0;
    while (i < left.length || j < right.length) {
      if (i < left.length && j < right.length && left[i] === right[j]) {
        middle.push({ kind: 'context', text: left[i] ?? '' });
        i += 1;
        j += 1;
      } else if (
        i < left.length &&
        (j === right.length || (table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0))
      ) {
        // Removed lines before added ones, as in unified diffs.
        middle.push({ kind: 'removed', text: left[i] ?? '' });
        i += 1;
      } else {
        middle.push({ kind: 'added', text: right[j] ?? '' });
        j += 1;
      }
    }
  }
  const all: DiffLine[] = [
    ...before.slice(0, start).map((text) => ({ kind: 'context' as const, text })),
    ...middle,
    ...before.slice(endBefore).map((text) => ({ kind: 'context' as const, text })),
  ];
  // Keep context lines near a change only.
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

const lines = (text: string) => (text === '' ? [] : text.replace(/\n$/u, '').split('\n'));

/** What changed from one workspace to another, file by file, in path order. */
export function diffWorkspaces(before: DesignWorkspace, after: DesignWorkspace): FileDiff[] {
  const paths = [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])].sort();
  const diffs: FileDiff[] = [];
  for (const path of paths) {
    const old = before.files[path];
    const now = after.files[path];
    if (old === now) continue;
    if (old === undefined)
      diffs.push({
        path,
        status: 'added',
        lines: lines(now ?? '').map((text) => ({ kind: 'added', text })),
      });
    else if (now === undefined)
      diffs.push({
        path,
        status: 'removed',
        lines: lines(old).map((text) => ({ kind: 'removed', text })),
      });
    else diffs.push({ path, status: 'changed', lines: lineDiff(lines(old), lines(now)) });
  }
  return diffs;
}
