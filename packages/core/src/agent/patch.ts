import type { WorkspaceChange } from '../design/changes.js';

/**
 * The text form of `apply_changes` (ADR-031). File text is a top-level string
 * argument, which providers that send nested arguments whole still stream piece by piece.
 *
 *     *** write styles/theme.css
 *     :root { --bg: #f6f1e7; }
 *     *** replace templates/home.liquid
 *     *** old
 *     <main>
 *     *** new
 *     <main class="journal">
 *     *** delete styles/old.css
 *
 * Only whole lines in exactly these forms are markers; spaces, tabs or a carriage return may end
 * them, since models write those by mistake. A write's content is the lines up to the
 * next file marker, ending with a newline; a replace's texts are the lines between its markers,
 * without the final newline.
 */
const FILE = /^\*\*\* (write|replace|delete) (\S+)[ \t\r]*$/u;
const SIDE = /^\*\*\* (old|new)[ \t\r]*$/u;

export const PATCH_FORMAT = `Changes, one file after another. Markers are whole lines:
*** write <path>      then the complete new content of the file
*** replace <path>    then a line "*** old", the exact text to find (it must occur once), a line "*** new", and the text to put there
*** delete <path>
Example:
*** write styles/theme.css
:root { --bg: #f6f1e7; }
*** replace templates/home.liquid
*** old
<main>
*** new
<main class="journal">`;

/** A change as far as the text has written it; `done` once a later marker (or the end) follows. */
export interface PatchChange {
  change: WorkspaceChange;
  done: boolean;
}

export type PatchResult = { ok: true; changes: PatchChange[] } | { ok: false; error: string };

const join = (lines: string[]) => lines.join('\n');

/**
 * Reads a patch. With `partial`, the text is still being written: the last line may be
 * unfinished, so a marker counts only once its line has ended, and a missing `*** new` is not an
 * error yet.
 */
export function parsePatch(text: string, options: { partial?: boolean } = {}): PatchResult {
  const partial = options.partial ?? false;
  const lines = text.split('\n');
  // The last line has not ended while the text is still being written.
  const unfinished = partial ? lines.pop() : undefined;
  if (!partial && lines.at(-1) === '') lines.pop();
  const changes: PatchChange[] = [];
  let current:
    | { type: 'write'; path: string; body: string[]; line: number }
    | { type: 'delete'; path: string; body: string[]; line: number }
    | { type: 'replace'; path: string; old: string[] | null; body: string[] | null; line: number }
    | null = null;

  const close = (done: boolean): string | null => {
    const open = current;
    if (!open) return null;
    if (open.type === 'write')
      changes.push({
        change: {
          type: 'write',
          path: open.path,
          content: open.body.length ? `${join(open.body)}\n` : '',
        },
        done,
      });
    else if (open.type === 'delete') {
      if (open.body.some((line) => line.trim()))
        return `line ${String(open.line)}: delete ${open.path} takes no text`;
      changes.push({ change: { type: 'delete', path: open.path }, done });
    } else {
      if (!open.old) return `line ${String(open.line)}: replace ${open.path} needs "*** old" next`;
      if (!open.body) {
        if (done || !partial)
          return `line ${String(open.line)}: replace ${open.path} needs "*** new"`;
        changes.push({
          change: { type: 'replace', path: open.path, oldText: join(open.old), newText: '' },
          done: false,
        });
        return null;
      }
      changes.push({
        change: {
          type: 'replace',
          path: open.path,
          oldText: join(open.old),
          newText: join(open.body),
        },
        done,
      });
    }
    return null;
  };

  for (const [index, line] of lines.entries()) {
    const number = index + 1;
    const file = FILE.exec(line);
    if (file) {
      const problem = close(true);
      if (problem) return { ok: false, error: problem };
      const type = file[1] as 'write' | 'replace' | 'delete';
      const path = file[2] ?? '';
      current =
        type === 'replace'
          ? { type, path, old: null, body: null, line: number }
          : type === 'write'
            ? { type, path, body: [], line: number }
            : { type, path, body: [], line: number };
      continue;
    }
    const side = SIDE.exec(line);
    if (side && current?.type === 'replace') {
      if (side[1] === 'old' && current.old === null) {
        current.old = [];
        continue;
      }
      if (side[1] === 'new' && current.old !== null && current.body === null) {
        current.body = [];
        continue;
      }
    }
    if (!current) {
      if (line.trim())
        return {
          ok: false,
          error: `line ${String(number)}: expected "*** write <path>" or similar`,
        };
      continue;
    }
    if (current.type === 'replace') {
      if (current.body) current.body.push(line);
      else if (current.old) current.old.push(line);
      else return { ok: false, error: `line ${String(number)}: expected "*** old"` };
    } else current.body.push(line);
  }
  // Text of the line being written counts as content so far, never as a marker.
  if (unfinished !== undefined && unfinished !== '' && current) {
    if (current.type === 'replace') (current.body ?? current.old)?.push(unfinished);
    else current.body.push(unfinished);
  }
  const problem = close(!partial);
  if (problem) return { ok: false, error: problem };
  if (!partial && !changes.length) return { ok: false, error: 'the patch has no changes' };
  return { ok: true, changes };
}

const lines = (text: string) => (text.endsWith('\n') || !text ? text : `${text}\n`);

/**
 * Writes changes in the patch form, for scripted models and tests. `parsePatch` reads back the
 * same changes, except that a written file always ends with a newline.
 */
export function formatPatch(changes: readonly WorkspaceChange[]): string {
  return changes
    .map((change) => {
      if (change.type === 'delete') return `*** delete ${change.path}\n`;
      if (change.type === 'write') return `*** write ${change.path}\n${lines(change.content)}`;
      return `*** replace ${change.path}\n*** old\n${change.oldText}\n*** new\n${change.newText}\n`;
    })
    .join('');
}
