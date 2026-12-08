import { escapeHtml } from '../shared/escape.js';

/**
 * Limits on the structure of an imported note. Markdown parsing and the HTML tree walks after it
 * recurse into nested containers and inline markup, and nested lists take superlinear time: a
 * note that nests thousands of levels deep can overflow the stack or hold a worker for minutes.
 * Real notes stay far below these values.
 */
export const MARKDOWN_LIMITS = {
  /** Block quotes and list levels open at once, estimated from each line's prefix. */
  maxContainerDepth: 64,
  /** Longest run of one inline delimiter character (`*`, `_`, `~`, `[`, `]`, `` ` ``). */
  maxDelimiterRun: 512,
} as const;

const LIST_MARKER = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/u;
const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
const DELIMITERS = new Set(['*', '_', '~', '[', ']', '`']);

/**
 * How deeply a note nests, estimated in one pass without parsing: each `>` in a line's prefix
 * opens a quote; list items nest by indentation, at least two columns per level.
 */
export function markdownStructure(markdown: string): {
  containerDepth: number;
  delimiterRun: number;
} {
  let containerDepth = 0;
  let delimiterRun = 0;
  let run = 0;
  let runChar = '';
  let fence = '';
  for (const line of markdown.split('\n')) {
    // Lines of a fenced code block at the top level are code, not structure.
    const match = FENCE.exec(line);
    const marker = match?.[1] ?? '';
    const rest = match ? line.slice(match[0].length) : '';
    if (fence) {
      const closes =
        marker !== '' &&
        marker.startsWith(fence[0] ?? '') &&
        marker.length >= fence.length &&
        rest.trim() === '';
      if (closes) fence = '';
      continue;
    }
    // A backtick fence's info string has no backtick (CommonMark); otherwise it is not a fence.
    if (marker !== '' && !(marker.startsWith('`') && rest.includes('`'))) {
      fence = marker;
      continue;
    }
    let quotes = 0;
    let columns = 0;
    let index = 0;
    // The prefix: spaces, tabs and quote markers, in any order.
    for (; index < line.length; index += 1) {
      const char = line[index];
      if (char === '>') quotes += 1;
      else if (char === ' ') columns += 1;
      else if (char === '\t') columns += 4 - (columns % 4);
      else break;
    }
    const listItem = LIST_MARKER.test(line.slice(index)) ? 1 : 0;
    const lists = listItem ? Math.floor(columns / 2) + 1 : 0;
    containerDepth = Math.max(containerDepth, quotes + lists);
  }
  for (const char of markdown) {
    if (DELIMITERS.has(char) && char === runChar) run += 1;
    else {
      runChar = DELIMITERS.has(char) ? char : '';
      run = runChar ? 1 : 0;
    }
    if (run > delimiterRun) delimiterRun = run;
  }
  return { containerDepth, delimiterRun };
}

/** Why a note is too complex to format, or null when it is within the limits. */
export function markdownTooComplex(markdown: string): string | null {
  const { containerDepth, delimiterRun } = markdownStructure(markdown);
  if (containerDepth > MARKDOWN_LIMITS.maxContainerDepth)
    return `nests ${String(containerDepth)} levels (limit ${String(MARKDOWN_LIMITS.maxContainerDepth)})`;
  if (delimiterRun > MARKDOWN_LIMITS.maxDelimiterRun)
    return `repeats a formatting character ${String(delimiterRun)} times (limit ${String(MARKDOWN_LIMITS.maxDelimiterRun)})`;
  return null;
}

/** The note as written, escaped: what a reader gets for a note too complex to format. */
export function unformattedArticle(markdown: string): string {
  return `<pre class="vibe-unformatted">${escapeHtml(markdown)}</pre>`;
}
