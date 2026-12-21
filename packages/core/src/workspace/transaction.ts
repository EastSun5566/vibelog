import type { ContentSnapshot } from '../content/types.js';
import { applyWorkspaceChanges, type ApplyChangesInput } from '../design/changes.js';
import { checkWorkspace, workspaceHash, type DesignWorkspace } from '../design/workspace.js';
import type { Renderer } from '../renderer/renderer.js';
import type { RouteKind, SiteRoute } from '../routes/manifest.js';
import { CODE_BLOCK_CONTRAST } from '../security/code-blocks.js';
import { TOKEN_REGRESSIONS } from '../security/design-tokens.js';
import { newReadabilityIssues } from '../security/readability.js';
import {
  newWriterText,
  WRITER_TEXT_FILTERS,
  type WriterTextEntry,
} from '../security/writer-text.js';
import {
  DiagnosticError,
  error,
  hasErrors,
  onRoute,
  type Diagnostic,
} from '../shared/diagnostics.js';

/** The last accepted state of a design being edited. */
export interface WorkspaceState {
  /** Increases by one with every accepted transaction. */
  sequence: number;
  workspace: DesignWorkspace;
  /** `workspaceHash(workspace)`. */
  hash: string;
}

export type TransactionResult =
  | {
      ok: true;
      state: WorkspaceState;
      changedPaths: string[];
      /** Warnings from checking and rendering; the transaction was accepted. */
      diagnostics: Diagnostic[];
    }
  | {
      ok: false;
      /**
       * True when the changes were written against something that is no longer there: another
       * sequence, a missing file, or `replace` text that matches zero or several times. The
       * writer should read the workspace again and retry.
       */
      conflict: boolean;
      /** The last accepted state, unchanged. */
      state: WorkspaceState;
      diagnostics: Diagnostic[];
    };

export interface TransactionInput {
  state: WorkspaceState;
  input: ApplyChangesInput;
  renderer: Renderer;
  /** The content the design is checked against; representative routes come from it. */
  content: ContentSnapshot;
  siteUrl: string;
  /**
   * Set for changes by VibeLog's AI: the change may not add words the writer did not write, other
   * than words in `request`, the writer's own request (ADR-035).
   */
  writerText?: { request: string };
  /**
   * Set for changes by VibeLog's AI: the change may not add a readability issue for a blog in
   * `language` (ADR-040). The writer's own changes only see them in the Style panel.
   */
  readability?: { language: string };
}

export function initialWorkspaceState(workspace: DesignWorkspace): WorkspaceState {
  return { sequence: 0, workspace, hash: workspaceHash(workspace) };
}

const REPRESENTATIVE_KINDS: readonly RouteKind[] = [
  'home',
  'post',
  'archive',
  'tags',
  'tag',
  'search',
  'not-found',
];

const smallestTags = new WeakMap<ContentSnapshot, string | null>();

/** The tag with the fewest posts: tag pages list every post of their tag. */
function smallestTag(content: ContentSnapshot): string | null {
  let slug = smallestTags.get(content);
  if (slug !== undefined) return slug;
  const counts = new Map(content.tags.map((tag) => [tag.slug, 0]));
  for (const post of content.posts)
    for (const tag of post.tags) counts.set(tag.slug, (counts.get(tag.slug) ?? 0) + 1);
  slug = null;
  let fewest = Number.POSITIVE_INFINITY;
  for (const [candidate, count] of counts)
    if (count < fewest) {
      fewest = count;
      slug = candidate;
    }
  smallestTags.set(content, slug);
  return slug;
}

/**
 * One route of each kind: every template and the layout render at least once. Given the
 * content, the tag route is the smallest tag's, so checking an edit does not take longer as a
 * blog grows; publishing still renders every route.
 */
export function representativeRoutes(
  routes: readonly SiteRoute[],
  content?: ContentSnapshot,
): SiteRoute[] {
  const tag = content ? smallestTag(content) : null;
  return REPRESENTATIVE_KINDS.flatMap((kind) => {
    const route =
      (kind === 'tag' && tag !== null
        ? routes.find((item) => item.kind === 'tag' && item.tagSlug === tag)
        : undefined) ?? routes.find((item) => item.kind === kind);
    return route ? [route] : [];
  });
}

/**
 * Steps 4 and 5 below, for a workspace that already passed `checkWorkspace`: templates and CSS
 * compiled, then one route of each kind rendered. Errors mean the design cannot be accepted.
 */
export async function checkDesign({
  workspace,
  renderer,
  content,
  siteUrl,
}: {
  workspace: DesignWorkspace;
  renderer: Renderer;
  content: ContentSnapshot;
  siteUrl: string;
}): Promise<Diagnostic[]> {
  const shape = checkWorkspace(workspace);
  if (hasErrors(shape.diagnostics)) return shape.diagnostics;
  const compiled = await renderer.compile(workspace);
  if (!compiled.design) return compiled.diagnostics;
  const diagnostics: Diagnostic[] = [...compiled.diagnostics];
  const routes = representativeRoutes(renderer.routes(content).routes, content);
  const rendered = await Promise.all(
    routes.map(async (route) => {
      try {
        const page = await renderer.renderPage({
          content,
          design: workspace,
          route,
          siteUrl,
          mode: 'preview',
        });
        return page.diagnostics;
      } catch (cause) {
        if (cause instanceof DiagnosticError) return onRoute(cause.diagnostics, route.path);
        throw cause;
      }
    }),
  );
  // Every page repeats its design's compile warnings, with its route: keep them once.
  const designWide = new Set(compiled.diagnostics.map(diagnosticKey));
  for (const item of rendered.flat())
    if (!designWide.has(diagnosticKey(item))) diagnostics.push(item);
  return diagnostics;
}

const diagnosticKey = (item: Diagnostic) =>
  [item.severity, item.code, item.path ?? '', item.line ?? '', item.message].join('\n');

/**
 * Problems that are a warning in a design (so designs saved before the check keep rendering) and
 * an error in a change that makes them: code blocks whose syntax colors cannot be read, and design
 * tokens the Style panel needs that the change removes or stops using. The workspace before the
 * change is compiled again (a cache hit in the render process) to tell the two apart.
 */
const REGRESSIONS = new Set([CODE_BLOCK_CONTRAST, ...TOKEN_REGRESSIONS]);

async function rejectRegressions(
  diagnostics: Diagnostic[],
  before: DesignWorkspace,
  renderer: Renderer,
): Promise<Diagnostic[]> {
  const key = (item: Diagnostic) => `${item.code}\n${item.path ?? ''}\n${item.message}`;
  if (!diagnostics.some((item) => REGRESSIONS.has(item.code))) return diagnostics;
  const known = new Set(
    (await renderer.compile(before)).diagnostics
      .filter((item) => REGRESSIONS.has(item.code))
      .map(key),
  );
  return diagnostics.map((item) =>
    REGRESSIONS.has(item.code) && !known.has(key(item)) ? { ...item, severity: 'error' } : item,
  );
}

export const WRITER_TEXT = 'design.writer-text';

function writerTextError(entry: WriterTextEntry): Diagnostic {
  const filters = [...WRITER_TEXT_FILTERS].join(', ');
  const message =
    entry.kind === 'rewrite-filter'
      ? `"${entry.text}" changes the writer's words. Show their fields as written (only ${filters}); shorten or restyle them with CSS (line-clamp, text-transform).`
      : `"${entry.text}" is text the writer did not write. Take UI words from text.* and show the writer's fields as written; do not add words of your own${entry.kind === 'css-content' ? ' in CSS content' : ''}.`;
  return error(WRITER_TEXT, message, entry.path);
}

/**
 * Applies a set of workspace changes as one transaction:
 *
 * 1. the expected sequence must be the current one;
 * 2. changes apply to a copy;
 * 3. paths, limits and the manifest are checked;
 * 4. templates and CSS are checked, with every referenced file (in a render process);
 * 5. one route of each kind is rendered, which also checks the structural rules
 *    (one `vibe-outlet`, one `vibe-post-content` on posts, the final document checks), and code
 *    blocks the change makes unreadable and design tokens it breaks are refused;
 *    a change by the AI that adds words the writer did not write is refused too (ADR-035), and so
 *    is one that adds a readability issue (ADR-040);
 * 6. the new state is accepted with the next sequence, or nothing changes.
 *
 * Templates and CSS can change together, so a design never passes through a broken half-step.
 */
export async function applyTransaction({
  state,
  input,
  renderer,
  content,
  siteUrl,
  writerText,
  readability,
}: TransactionInput): Promise<TransactionResult> {
  const reject = (conflict: boolean, diagnostics: Diagnostic[]): TransactionResult => ({
    ok: false,
    conflict,
    state,
    diagnostics,
  });

  if (input.expectedSequence !== state.sequence)
    return reject(true, [
      error(
        'workspace.sequence-conflict',
        `The workspace is at sequence ${String(state.sequence)}, not ${String(input.expectedSequence)}; read it again`,
      ),
    ]);

  const applied = applyWorkspaceChanges(state.workspace, input.changes);
  if (!applied.ok) return reject(applied.conflict, applied.diagnostics);
  const { workspace, changedPaths } = applied;

  // Cheap checks first, in this process: no untrusted parsing beyond JSON.
  const shape = checkWorkspace(workspace);
  if (hasErrors(shape.diagnostics)) return reject(false, shape.diagnostics);

  const checked = await checkDesign({ workspace, renderer, content, siteUrl });
  const diagnostics = await rejectRegressions(checked, state.workspace, renderer);
  if (hasErrors(diagnostics)) return reject(false, diagnostics);
  if (writerText) {
    const [before, after] = await Promise.all([
      renderer.writerText(state.workspace),
      renderer.writerText(workspace),
    ]);
    const added = newWriterText(before, after, writerText.request).map(writerTextError);
    if (added.length) return reject(false, [...diagnostics, ...added]);
  }
  if (readability) {
    const [before, after] = await Promise.all([
      renderer.readability(state.workspace, readability.language),
      renderer.readability(workspace, readability.language),
    ]);
    const added = newReadabilityIssues(before.issues, after.issues).map((issue) =>
      error(issue.code, issue.message, issue.path, { line: issue.line }),
    );
    if (added.length) return reject(false, [...diagnostics, ...added]);
  }

  return {
    ok: true,
    state: { sequence: state.sequence + 1, workspace, hash: workspaceHash(workspace) },
    changedPaths,
    diagnostics,
  };
}
