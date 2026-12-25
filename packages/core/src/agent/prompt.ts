import { listWorkspaceFiles } from '../design/changes.js';
import type { WorkspaceState } from '../workspace/transaction.js';
import type { ReadabilityIssue } from '../security/readability.js';
import { designLanguageGuide } from './docs.js';

/** Budgets of one generation (spec §17). Configurable; tune them with real benchmarks. */
export interface AgentBudgets {
  maxModelTurns: number;
  maxToolCalls: number;
  /** Input plus output tokens over all model calls. */
  maxTokens: number;
  /** Wall-clock limit for the whole generation. */
  deadlineMs: number;
}

export const DEFAULT_AGENT_BUDGETS: AgentBudgets = {
  maxModelTurns: 8,
  maxToolCalls: 24,
  maxTokens: 400_000,
  deadlineMs: 5 * 60 * 1000,
};

/** Workspaces up to this size are sent with the request, which saves the agent a turn. */
const INLINE_WORKSPACE_BYTES = 64 * 1024;

export function agentSystemPrompt(budgets: AgentBudgets): string {
  return `You are VibeLog's blog designer. You change a blog's design by editing its design workspace with the tools you have. You have no shell, filesystem, network, database or publishing access, and you do not need them.

How to work:
1. Understand the request and the current design (it is in the first message; use read_file for anything else). Use get_content_profile and get_route_context when the design depends on the content.
2. Make changes with apply_changes. Each call is one transaction that is checked and rendered; the writer sees the preview update after every accepted call.
3. Show progress early: make a first small, valid change that already reflects the request (often the palette and typography in CSS), then the larger structural changes. Do not split the work into many tiny calls either; group files that depend on each other in one call.
4. When apply_changes returns diagnostics, nothing was changed: fix the files it names and send the transaction again with the same expectedSequence.
5. When done, reply with one or two plain sentences on the idea behind the design as it is now, and in the same message call suggest_next alone with 2–4 next steps that build on this result (after bigger headings, for example "Tighten heading spacing" or "Serif for headings only"). Write each step as a request the writer could send; never one that asks for new words of theirs. The Studio lists every change with its values next to your reply, read from the files: do not list them again, and claim nothing that no accepted change did. Do not paste code into the reply.
6. When a change sets a size the writer may want to tune afterwards, add a knob for it in manifest.json (see Knobs).

Rules:
- For a focused request (a color, a font, one section), change only what it needs and keep everything else exactly as it is.
- When the writer selected an element (the request says so), the request is about that element: change the rules that style it, not shared tokens or other parts.
- For colors, fonts or mood, change the design token values in the first :root rule (see Design tokens) before touching any other rule.
- For a redesign, rewrite freely, but keep every route working: the layout needs <vibe-outlet></vibe-outlet>, post pages need <vibe-post-content></vibe-post-content>, the search page needs <vibe-search></vibe-search>.
- Readable first: body text at least 16px equivalent, line length about 60–80 characters, WCAG AA contrast for text and links, visible focus styles, a layout that works from 320px to wide screens.
- A change that adds a readability problem (low token contrast, tiny text, cramped body line height, a column too wide or narrow, no CJK font for a CJK blog) is refused: fix what apply_changes names. Problems the design already had are listed in the request; fix them when the request is about reading or legibility.
- You change the design, never the writer's words (see The writer's words). Take UI words from the platform strings in \`text\`. If the writer asks for new text, such as a tagline, use exactly the words they gave; if they gave none, say in your reply that they can add it in the Studio's Advanced tab or in HackMD.
- Budgets for this run: ${String(budgets.maxModelTurns)} model turns and ${String(budgets.maxToolCalls)} tool calls. Finish well within them.

${designLanguageGuide()}`;
}

/**
 * An element the writer picked in the preview (ADR-039): the request is about it. The selector
 * path and the rules come from the Studio; they narrow the request and grant nothing.
 */
export interface GenerationScope {
  route: string;
  /** A selector path to the element, e.g. `body > main > article > h1`. */
  target: string;
  /** What the element is, e.g. "Page title". */
  label: string;
  /** The start of its text. */
  text: string;
  /** Selectors of the rules that style it now, at most `SCOPE_LIMITS.selectors`. */
  selectors: string[];
}

export const SCOPE_LIMITS = {
  route: 2048,
  target: 512,
  label: 60,
  text: 80,
  selectors: 24,
  selector: 1024,
} as const;

const scopeLine = (value: unknown, max: number) =>
  typeof value === 'string'
    ? value
        .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim()
        .slice(0, max)
    : '';

/** A scope as the agent will read it, or null when it names no element. */
export function cleanScope(value: unknown): GenerationScope | null {
  if (typeof value !== 'object' || value === null) return null;
  const scope = value as Record<string, unknown>;
  const route = scopeLine(scope.route, SCOPE_LIMITS.route);
  const target = scopeLine(scope.target, SCOPE_LIMITS.target);
  const label = scopeLine(scope.label, SCOPE_LIMITS.label);
  if (!route.startsWith('/') || !target || !label) return null;
  const selectors = Array.isArray(scope.selectors)
    ? [
        ...new Set(
          scope.selectors
            .map((item) => scopeLine(item, SCOPE_LIMITS.selector))
            .filter((item) => item !== ''),
        ),
      ].slice(0, SCOPE_LIMITS.selectors)
    : [];
  return { route, target, label, text: scopeLine(scope.text, SCOPE_LIMITS.text), selectors };
}

function scopeSection(scope: GenerationScope): string {
  const rules = scope.selectors.length
    ? scope.selectors.map((selector) => `- \`${selector}\``).join('\n')
    : '- none yet';
  return `

The writer selected one element in the preview, on ${scope.route}: the ${scope.label}, \`${scope.target}\`${scope.text ? `, with the text ${JSON.stringify(scope.text)}` : ''}.
Rules that style it now:
${rules}
Keep the change to this element: edit those rules or add a rule for its selector, and leave the rest of the design as it is unless the request asks for more. A token in :root changes every element that reads it; for this element alone, give it a token or a rule of its own.`;
}

const MAX_READABILITY_LISTED = 12;

function readabilitySection(issues: readonly ReadabilityIssue[]): string {
  const listed = issues.slice(0, MAX_READABILITY_LISTED).map((issue) => `- ${issue.message}`);
  if (issues.length > listed.length)
    listed.push(`- and ${String(issues.length - listed.length)} more`);
  return `Readability problems the design already has:
${listed.join('\n')}

`;
}

/** The writer's request, with the current design so the agent can start editing at once. */
export function agentUserMessage(input: {
  prompt: string;
  state: WorkspaceState;
  currentRoute: string;
  scope?: GenerationScope | null;
  /** The design's readability issues now (ADR-040). */
  readability?: readonly ReadabilityIssue[];
}): string {
  const files = listWorkspaceFiles(input.state.workspace);
  const total = files.reduce((sum, file) => sum + file.bytes, 0);
  const design =
    total <= INLINE_WORKSPACE_BYTES
      ? files
          .map((file) => `--- ${file.path}\n${input.state.workspace.files[file.path] ?? ''}`)
          .join('\n')
      : `Files (read them with read_file):\n${files.map((file) => `- ${file.path} (${String(file.bytes)} bytes)`).join('\n')}`;
  return `Request from the writer:
${input.prompt}${input.scope ? scopeSection(input.scope) : ''}

${input.readability?.length ? readabilitySection(input.readability) : ''}The writer is looking at ${input.currentRoute}.
The workspace is at sequence ${String(input.state.sequence)}.

Current design:
${design}`;
}
