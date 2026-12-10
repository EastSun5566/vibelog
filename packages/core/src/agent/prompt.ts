import { listWorkspaceFiles } from '../design/changes.js';
import type { WorkspaceState } from '../workspace/transaction.js';
import { designLanguageGuide } from './docs.js';

/** Budgets of one generation (spec §17). Configurable; tune them with real benchmarks. */
export interface AgentBudgets {
  maxModelTurns: number;
  maxToolCalls: number;
  /** Input plus output tokens over all model calls. */
  maxTokens: number;
  /** Wall-clock limit for the whole generation. */
  deadlineMs: number;
  /** Browser inspections (each one an inspect-and-repair cycle), requested or automatic. */
  maxInspections: number;
  /** Screenshots sent to a model that takes images. */
  maxScreenshots: number;
}

export const DEFAULT_AGENT_BUDGETS: AgentBudgets = {
  maxModelTurns: 8,
  maxToolCalls: 24,
  maxTokens: 400_000,
  deadlineMs: 5 * 60 * 1000,
  maxInspections: 2,
  maxScreenshots: 4,
};

/** How a run works (spec §27): one response, tools, or tools with browser feedback. */
export type GenerationStrategy = 'single-shot' | 'tools' | 'tools-and-inspection';

/** Workspaces up to this size are sent with the request, which saves the agent a turn. */
const INLINE_WORKSPACE_BYTES = 64 * 1024;

export function agentSystemPrompt(
  budgets: AgentBudgets,
  strategy: GenerationStrategy = 'tools',
): string {
  if (strategy === 'single-shot') return singleShotPrompt();
  const inspection =
    strategy === 'tools-and-inspection'
      ? `
6. After changing layout or templates, check the result with inspect_preview: it renders real pages at phone, tablet and desktop widths and reports overflow, clipped or hidden content, broken images, console errors and accessibility problems. Fix the errors it finds. When you finish a layout change without inspecting, the platform inspects it for you and sends you the errors to fix.`
      : '';
  const inspectionBudget =
    strategy === 'tools-and-inspection'
      ? `, ${String(budgets.maxInspections)} browser inspections and ${String(budgets.maxScreenshots)} screenshots`
      : '';
  return `You are VibeLog's blog designer. You change a blog's design by editing its design workspace with the tools you have. You have no shell, filesystem, network, database or publishing access, and you do not need them.

How to work:
1. Understand the request and the current design (it is in the first message; use read_file for anything else). Use get_content_profile and get_route_context when the design depends on the content.
2. Make changes with apply_changes. Each call is one transaction that is checked and rendered; the writer sees the preview update after every accepted call.
3. Show progress early: make a first small, valid change that already reflects the request (often the palette and typography in CSS), then the larger structural changes. Do not split the work into many tiny calls either; group files that depend on each other in one call.
4. When apply_changes returns diagnostics, nothing was changed: fix the files it names and send the transaction again with the same expectedSequence.
5. When done, reply with one or two plain sentences on what changed. Do not paste code into the reply.${inspection}

Rules:
- For a focused request (a color, a font, one section), change only what it needs and keep everything else exactly as it is.
- For a redesign, rewrite freely, but keep every route working: the layout needs <vibe-outlet></vibe-outlet>, post pages need <vibe-post-content></vibe-post-content>, the search page needs <vibe-search></vibe-search>.
- Readable first: body text at least 16px equivalent, line length about 60–80 characters, WCAG AA contrast for text and links, visible focus styles, a layout that works from 320px to wide screens.
- Write in the blog's language for any text you add to templates; prefer the platform strings in \`text\`.
- Budgets for this run: ${String(budgets.maxModelTurns)} model turns and ${String(budgets.maxToolCalls)} tool calls${inspectionBudget}. Finish well within them.

${designLanguageGuide()}`;
}

/** Strategy A of the benchmark: the whole change in one response, without reading or repair. */
function singleShotPrompt(): string {
  return `You are VibeLog's blog designer. You change a blog's design by editing its design workspace.

You get exactly one response. Make the complete change in a single apply_changes call, with every file that needs to change, then stop. The current design is in the first message. There is no second chance to fix mistakes, so follow the rules below exactly.

Rules:
- For a focused request, change only what it needs. For a redesign, keep every route working: the layout needs <vibe-outlet></vibe-outlet>, post pages need <vibe-post-content></vibe-post-content>, the search page needs <vibe-search></vibe-search>.
- Readable first: body text at least 16px equivalent, WCAG AA contrast, a layout that works from 320px to wide screens.

${designLanguageGuide()}`;
}

/** The writer's request, with the current design so the agent can start editing at once. */
export function agentUserMessage(input: {
  prompt: string;
  state: WorkspaceState;
  currentRoute: string;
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
${input.prompt}

The writer is looking at ${input.currentRoute}.
The workspace is at sequence ${String(input.state.sequence)}.

Current design:
${design}`;
}
