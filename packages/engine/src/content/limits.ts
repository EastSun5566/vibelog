import { escapeHtml } from '../shared/escape.js';

export {
  MARKDOWN_LIMITS,
  markdownStructure,
  markdownTooComplex,
} from '@vibelog/core/markdown-pipeline';

/** The note as written, escaped: what a reader gets for a note too complex to format. */
export function unformattedArticle(markdown: string): string {
  return `<pre class="vibe-unformatted">${escapeHtml(markdown)}</pre>`;
}
