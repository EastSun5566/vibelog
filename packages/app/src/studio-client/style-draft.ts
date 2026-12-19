import type { ChangeDraft } from './drafts.js';

/** The longest draft the Studio sends; the frame and the server refuse longer ones. */
export const MAX_STYLE_DRAFT_LENGTH = 512 * 1024;

/**
 * The prefix of `css` up to its last complete statement: a `}` or `;` at the outer level, outside
 * strings and comments. A rule the model is still writing is left out; so is text after a `}`
 * that closes a block opened before `css` starts, which a replacement can hold.
 */
export function completeRules(css: string): string {
  let depth = 0;
  let end = 0;
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < css.length; index++) {
    const char = css[index];
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = null;
      else if (char === '\n') quote = null;
      continue;
    }
    if (char === '/' && css[index + 1] === '*') {
      const close = css.indexOf('*/', index + 2);
      if (close === -1) break;
      index = close + 1;
      continue;
    }
    if (char === '\\') index += 1;
    else if (char === '"' || char === "'") quote = char;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth <= 0) end = index + 1;
    } else if (char === ';' && depth <= 0) end = index + 1;
  }
  return css.slice(0, end);
}

const STRUCTURE = /[{};]/u;

/** The stylesheets in the manifest's order; none when it cannot be read. */
function stylesheets(files: Readonly<Record<string, string>>): string[] {
  try {
    const manifest = JSON.parse(files['manifest.json'] ?? '{}') as { styles?: unknown };
    return Array.isArray(manifest.styles)
      ? manifest.styles.filter((path): path is string => typeof path === 'string')
      : [];
  } catch {
    return [];
  }
}

/**
 * The CSS the AI has written so far, as an overlay on the session's design (ADR-034): each
 * stylesheet it changes, with its drafts applied in order and cut to complete rules, in the
 * manifest's order. A replacement counts once the model writes its new text and its old text is
 * found exactly once; only the complete part of the new text is used, unless both texts are
 * parts of one value. Templates are not drafted.
 * Empty when no stylesheet is being changed.
 */
export function draftStylesheets(
  drafts: readonly ChangeDraft[],
  files: Readonly<Record<string, string>>,
): string {
  const parts: string[] = [];
  for (const path of stylesheets(files)) {
    let text = files[path];
    let changed = false;
    for (const draft of drafts) {
      if (draft.path !== path) continue;
      if (draft.op === 'write' && draft.content !== undefined) {
        text = draft.content;
        changed = true;
      } else if (
        draft.op === 'replace' &&
        text !== undefined &&
        draft.oldText &&
        draft.newText !== undefined
      ) {
        const at = text.indexOf(draft.oldText);
        if (at === -1 || text.includes(draft.oldText, at + 1)) continue;
        // A value swapped for another (`#c2410c` for `#2563eb`) has no statement to complete.
        const value = !STRUCTURE.test(draft.oldText) && !STRUCTURE.test(draft.newText);
        const newText = value ? draft.newText : completeRules(draft.newText);
        text = text.slice(0, at) + newText + text.slice(at + draft.oldText.length);
        changed = true;
      }
    }
    if (changed && text !== undefined) {
      const complete = completeRules(text);
      if (complete.trim()) parts.push(complete);
    }
  }
  const css = parts.join('\n');
  return css.length > MAX_STYLE_DRAFT_LENGTH ? '' : css;
}
