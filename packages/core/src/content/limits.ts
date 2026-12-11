import { escapeHtml } from '../shared/escape.js';

/**
 * Limits on the structure of a note, shared by every place that parses one (sync, descriptions,
 * the import). Markdown parsing and the HTML tree walks after it
 * recurse into nested containers and inline markup, and nested lists and unmatched inline
 * delimiters take superlinear time: a note that nests thousands of levels deep can overflow the
 * stack or hold a worker for minutes. Real notes stay far below these values.
 */
export const MARKDOWN_LIMITS = {
  /** Block quotes and list levels open at once, estimated from each line's prefix. */
  maxContainerDepth: 64,
  /** Longest run of one inline delimiter character (`*`, `_`, `~`, `[`, `]`, `` ` ``). */
  maxDelimiterRun: 512,
  /** Inline delimiter characters in one paragraph, list item, heading or table row. */
  maxBlockDelimiters: 4096,
} as const;

/** A quote marker or list marker that opens a container, with the spaces after it. */
const CONTAINER_OPENER = /^(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$))[ \t]*/u;
/** `- - -`, `* * *`, `___`: a rule, not a list. */
const THEMATIC_BREAK = /^(?:([-*_])[ \t]*){3,}$/u;
const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
const DELIMITERS = new Set(['*', '_', '~', '[', ']', '`']);

/** The column after `spaces` (spaces and tabs) when it starts at column `from`. */
function width(spaces: string, from: number): number {
  let columns = from;
  for (const char of spaces) columns += char === '\t' ? 4 - (columns % 4) : 1;
  return columns;
}

/**
 * How deeply a note nests and how much inline markup it holds, estimated in one pass without
 * parsing. Each `>` opens a quote and each list marker a list, whether at the start of the line
 * or after another marker (`- - - x` is three lists); list items also nest by indentation, at
 * least two columns per level. Lines of fenced code are skipped.
 */
export function markdownStructure(markdown: string): {
  containerDepth: number;
  delimiterRun: number;
  blockDelimiters: number;
} {
  let containerDepth = 0;
  let delimiterRun = 0;
  let blockDelimiters = 0;
  let block = 0;
  let fence = '';
  for (const line of markdown.split('\n')) {
    // Lines of a fenced code block at the top level are code, not structure.
    const match = FENCE.exec(line);
    const marker = match?.[1] ?? '';
    const info = match ? line.slice(match[0].length) : '';
    if (fence) {
      const closes =
        marker !== '' &&
        marker.startsWith(fence[0] ?? '') &&
        marker.length >= fence.length &&
        info.trim() === '';
      if (closes) fence = '';
      continue;
    }
    // A backtick fence's info string has no backtick (CommonMark); otherwise it is not a fence.
    if (marker !== '' && !(marker.startsWith('`') && info.includes('`'))) {
      fence = marker;
      block = 0;
      continue;
    }
    let quotes = 0;
    let index = 0;
    // Leading indentation, then quote and list markers in any order.
    while (line[index] === ' ' || line[index] === '\t') index += 1;
    let columns = width(line.slice(0, index), 0);
    let rest = line.slice(index);
    let listItems = 0;
    if (!THEMATIC_BREAK.test(rest))
      for (let opener = CONTAINER_OPENER.exec(rest); opener; opener = CONTAINER_OPENER.exec(rest)) {
        if (!opener[0].startsWith('>')) listItems += 1;
        else {
          quotes += 1;
          // Indentation inside a quote nests lists as it does outside one.
          // (One space after `>` belongs to the marker.)
          if (listItems === 0) columns = width(opener[0].slice(1).replace(/^ /u, ''), columns);
        }
        rest = rest.slice(opener[0].length);
      }
    const lists = listItems ? Math.floor(columns / 2) + listItems : 0;
    containerDepth = Math.max(containerDepth, quotes + lists);

    // Inline markup is resolved per paragraph, list item, heading or table row.
    const trimmed = rest.trim();
    if (trimmed === '' || listItems > 0 || trimmed.startsWith('#') || trimmed.startsWith('|'))
      block = 0;
    let run = 0;
    let runChar = '';
    for (const char of rest) {
      if (!DELIMITERS.has(char)) {
        runChar = '';
        continue;
      }
      block += 1;
      run = char === runChar ? run + 1 : 1;
      runChar = char;
      if (run > delimiterRun) delimiterRun = run;
    }
    if (block > blockDelimiters) blockDelimiters = block;
  }
  return { containerDepth, delimiterRun, blockDelimiters };
}

/** Why a note is too complex to format, or null when it is within the limits. */
export function markdownTooComplex(markdown: string): string | null {
  const { containerDepth, delimiterRun, blockDelimiters } = markdownStructure(markdown);
  if (containerDepth > MARKDOWN_LIMITS.maxContainerDepth)
    return `nests ${String(containerDepth)} levels (limit ${String(MARKDOWN_LIMITS.maxContainerDepth)})`;
  if (delimiterRun > MARKDOWN_LIMITS.maxDelimiterRun)
    return `repeats a formatting character ${String(delimiterRun)} times (limit ${String(MARKDOWN_LIMITS.maxDelimiterRun)})`;
  if (blockDelimiters > MARKDOWN_LIMITS.maxBlockDelimiters)
    return `has ${String(blockDelimiters)} formatting characters in one paragraph (limit ${String(MARKDOWN_LIMITS.maxBlockDelimiters)})`;
  return null;
}

/**
 * The note as written, escaped: what a reader gets for a note too complex to format. The
 * Markdown sanitizer has already turned every `<` of such a note into `&lt;` (it cannot tell
 * code from text without parsing); that is undone first, so readers see `<` rather than a
 * literal `&lt;`. Everything is escaped again here, so the `<` stays text.
 */
export function unformattedArticle(markdown: string): string {
  return `<pre class="vibe-unformatted">${escapeHtml(markdown.replaceAll('&lt;', '<'))}</pre>`;
}
