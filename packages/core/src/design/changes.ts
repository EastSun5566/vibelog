import { error, type Diagnostic } from '../shared/diagnostics.js';
import { checkWorkspacePath, MANIFEST_PATH, type DesignWorkspace } from './workspace.js';

/** One edit to a design workspace. Paths are logical workspace paths, never OS paths. */
export type WorkspaceChange =
  | { type: 'write'; path: string; content: string }
  /** Replaces the one occurrence of `oldText`; zero or several occurrences are a conflict. */
  | { type: 'replace'; path: string; oldText: string; newText: string }
  | { type: 'delete'; path: string };

export interface ApplyChangesInput {
  /** The workspace sequence the changes were written against. */
  expectedSequence: number;
  changes: WorkspaceChange[];
}

/** Most changes in one transaction: more than a whole workspace's files, fewer than a flood. */
export const MAX_CHANGES = 128;

export type ChangeResult =
  | { ok: true; workspace: DesignWorkspace; changedPaths: string[] }
  | { ok: false; conflict: boolean; diagnostics: Diagnostic[] };

/** Start offsets of every occurrence of `needle`, overlapping ones included. */
function occurrences(text: string, needle: string, limit = 2): number[] {
  const found: number[] = [];
  for (let index = text.indexOf(needle); index !== -1 && found.length < limit;) {
    found.push(index);
    index = text.indexOf(needle, index + 1);
  }
  return found;
}

/**
 * Applies changes, in order, to a copy of the workspace. All or nothing: the first change that
 * cannot apply fails the whole set, and the input workspace is never modified. Only shape is
 * checked here (paths, existence, unique matches); limits, templates and CSS are checked by the
 * transaction.
 */
export function applyWorkspaceChanges(
  workspace: DesignWorkspace,
  changes: readonly WorkspaceChange[],
): ChangeResult {
  if (changes.length === 0)
    return { ok: false, conflict: false, diagnostics: [error('change.empty', 'No changes')] };
  if (changes.length > MAX_CHANGES)
    return {
      ok: false,
      conflict: false,
      diagnostics: [
        error('change.too-many', `More than ${String(MAX_CHANGES)} changes in one transaction`),
      ],
    };
  const files: Record<string, string> = { ...workspace.files };
  const changed = new Set<string>();
  const fail = (code: string, message: string, path: string, conflict = false): ChangeResult => ({
    ok: false,
    conflict,
    diagnostics: [error(code, message, path)],
  });

  for (const [index, change] of changes.entries()) {
    const at = `change ${String(index + 1)}`;
    const problem = checkWorkspacePath(change.path);
    if (problem) return fail('change.invalid-path', `${at}: ${problem}`, change.path);
    const current = Object.hasOwn(files, change.path) ? files[change.path] : undefined;
    switch (change.type) {
      case 'write':
        if (typeof change.content !== 'string')
          return fail('change.invalid', `${at}: content must be text`, change.path);
        files[change.path] = change.content;
        break;
      case 'replace': {
        if (current === undefined)
          return fail('change.missing-file', `${at}: the file does not exist`, change.path, true);
        if (typeof change.oldText !== 'string' || typeof change.newText !== 'string')
          return fail('change.invalid', `${at}: oldText and newText must be text`, change.path);
        if (change.oldText === '')
          return fail('change.invalid', `${at}: oldText must not be empty`, change.path);
        const found = occurrences(current, change.oldText);
        if (found.length === 0)
          return fail('change.no-match', `${at}: oldText was not found`, change.path, true);
        if (found.length > 1)
          return fail(
            'change.ambiguous-match',
            `${at}: oldText occurs more than once; include more surrounding text`,
            change.path,
            true,
          );
        const start = found[0] ?? 0;
        // Spliced, not String.replace: `$&` and friends in newText stay literal.
        files[change.path] =
          current.slice(0, start) + change.newText + current.slice(start + change.oldText.length);
        break;
      }
      case 'delete':
        if (current === undefined)
          return fail('change.missing-file', `${at}: the file does not exist`, change.path, true);
        if (change.path === MANIFEST_PATH)
          return fail('change.invalid', `${at}: manifest.json cannot be deleted`, change.path);
        Reflect.deleteProperty(files, change.path);
        break;
      default:
        return fail(
          'change.invalid',
          `${at}: unknown change type`,
          // Input comes from outside the type system; the path was checked above.
          (change as WorkspaceChange).path,
        );
    }
    changed.add(change.path);
  }
  return { ok: true, workspace: { files }, changedPaths: [...changed].sort() };
}

export interface WorkspaceFile {
  path: string;
  bytes: number;
}

/** The workspace's files, sorted, with their sizes: what the design agent's `listFiles` sees. */
export function listWorkspaceFiles(workspace: DesignWorkspace): WorkspaceFile[] {
  return Object.entries(workspace.files)
    .map(([path, content]) => ({ path, bytes: Buffer.byteLength(content, 'utf8') }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

/** One file's text, or null when it does not exist. */
export function readWorkspaceFile(workspace: DesignWorkspace, path: string): string | null {
  return Object.hasOwn(workspace.files, path) ? (workspace.files[path] ?? null) : null;
}
