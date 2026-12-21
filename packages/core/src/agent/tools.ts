import type { Tool } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import type { ContentSnapshot } from '../content/types.js';
import {
  listWorkspaceFiles,
  readWorkspaceFile,
  type ApplyChangesInput,
} from '../design/changes.js';
import { WORKSPACE_LIMITS } from '../design/workspace.js';
import type { Diagnostic } from '../shared/diagnostics.js';
import type { TransactionResult, WorkspaceState } from '../workspace/transaction.js';
import { componentGuide } from './docs.js';
import { PATCH_FORMAT, parsePatch } from './patch.js';
import { contentProfile, routeContext } from './profile.js';

/**
 * Everything the agent's tools can reach: the design being edited and the blog's content. No
 * shell, filesystem, network, database, git or publishing (spec §15).
 */
export interface AgentWorkspace {
  content: ContentSnapshot;
  /** The last accepted state. */
  current(): WorkspaceState;
  /** One workspace transaction (ADR-014); the same path manual edits take. */
  apply(input: ApplyChangesInput): Promise<TransactionResult>;
  /** Checks the current workspace as a transaction would, without changing it. */
  validate(): Promise<Diagnostic[]>;
}

/** Bounds of the next steps the agent offers after a run (ADR-038). */
export const SUGGESTION_LIMITS = { min: 2, max: 4, label: 40, prompt: 240 } as const;

/** A next step the agent offers: a chip's label and the request it puts in the prompt. */
export interface Suggestion {
  label: string;
  prompt: string;
}

const clean = (value: unknown) =>
  String(value)
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();

/** The suggestions as the writer will see them: trimmed, one line each, no repeated labels. */
export function cleanSuggestions(items: unknown): Suggestion[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const result: Suggestion[] = [];
  for (const item of items as { label?: unknown; prompt?: unknown }[]) {
    const label = clean(item.label).slice(0, SUGGESTION_LIMITS.label);
    const prompt = clean(item.prompt).slice(0, SUGGESTION_LIMITS.prompt);
    const key = label.toLowerCase();
    if (!label || !prompt || seen.has(key)) continue;
    seen.add(key);
    result.push({ label, prompt });
  }
  return result.slice(0, SUGGESTION_LIMITS.max);
}

const path = Type.String({ minLength: 1, maxLength: WORKSPACE_LIMITS.maxPathLength });

export const AGENT_TOOLS = [
  {
    name: 'list_files',
    description:
      'List the files of the design being edited, with sizes and the workspace sequence.',
    parameters: Type.Object({}),
  },
  {
    name: 'read_file',
    description: 'Read one file of the design.',
    parameters: Type.Object({ path }),
  },
  {
    name: 'get_content_profile',
    description:
      "Summary of the blog's content: site and author, post and tag counts, title lengths, which posts have code, math, images or tables, CJK text, and sample routes.",
    parameters: Type.Object({}),
  },
  {
    name: 'get_route_context',
    description:
      'The exact variables a route template receives for one page, e.g. "/" or "/blog/some-post/". Long lists are shortened.',
    parameters: Type.Object({ route: Type.String({ minLength: 1, maxLength: 512 }) }),
  },
  {
    name: 'get_component_catalog',
    description:
      'The platform components a design can place, where they may go and what they render.',
    parameters: Type.Object({}),
  },
  {
    name: 'apply_changes',
    description: `Apply changes to the design as one transaction: every change is applied, checked and rendered together, or none is. Change templates and CSS that depend on each other in the same call. Returns the new sequence, or diagnostics with file, line and route.\n\nThe patch format:\n${PATCH_FORMAT}`,
    // The changes are one top-level string, so providers that send nested arguments whole still
    // stream the file text (ADR-031). A replace carries its old and its new text, so a valid
    // patch can be twice the workspace.
    parameters: Type.Object({
      expectedSequence: Type.Integer({ minimum: 0 }),
      patch: Type.String({ minLength: 1, maxLength: WORKSPACE_LIMITS.maxWorkspaceBytes * 2 }),
    }),
  },
  {
    name: 'validate',
    description:
      'Check the current design without changing it: templates, CSS and one rendered page of each route kind.',
    parameters: Type.Object({}),
  },
  {
    name: 'suggest_next',
    description:
      'Offer the writer 2–4 next steps that build on what you just changed. Each is a short label and the request the writer could send for it. Call it last, alone, in the same message as your reply: the run ends with it.',
    parameters: Type.Object({
      suggestions: Type.Array(
        Type.Object({
          label: Type.String({ minLength: 1, maxLength: SUGGESTION_LIMITS.label }),
          prompt: Type.String({ minLength: 1, maxLength: SUGGESTION_LIMITS.prompt }),
        }),
        { minItems: SUGGESTION_LIMITS.min, maxItems: SUGGESTION_LIMITS.max },
      ),
    }),
  },
] as const satisfies readonly Tool[];

export type AgentToolName = (typeof AGENT_TOOLS)[number]['name'];

export interface ToolOutcome {
  /** What goes back to the model. */
  text: string;
  isError: boolean;
  /** A short description of the step for the activity stream, e.g. "Updating styles/theme.css". */
  activity: string;
  /** Set when an `apply_changes` call was accepted. */
  accepted?: { sequence: number; hash: string; changedPaths: string[] };
  /** Diagnostics of an `apply_changes` or `validate` call. */
  diagnostics?: Diagnostic[];
  /** The next steps of an accepted `suggest_next` call. */
  suggestions?: Suggestion[];
}

const MAX_DIAGNOSTICS = 20;
const compact = (diagnostics: readonly Diagnostic[]) =>
  diagnostics
    .slice(0, MAX_DIAGNOSTICS)
    .map(({ severity, code, message, path, line, column, route, excerpt }) => ({
      severity,
      code,
      message,
      ...(path ? { path } : {}),
      ...(line ? { line } : {}),
      ...(column ? { column } : {}),
      ...(route ? { route } : {}),
      ...(excerpt ? { excerpt } : {}),
    }));
const json = (value: unknown) => JSON.stringify(value);

/** What a step looks like in the activity stream, before it runs. */
export function describeToolCall(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'list_files':
      return "Reading the design's files";
    case 'read_file':
      return `Reading ${String(args.path)}`;
    case 'get_content_profile':
      return "Looking at the blog's content";
    case 'get_route_context':
      return `Looking at the data for ${String(args.route)}`;
    case 'get_component_catalog':
      return 'Looking at the platform components';
    case 'apply_changes': {
      const parsed = parsePatch(String(args.patch));
      const changes = parsed.ok ? parsed.changes : [];
      const paths = [...new Set(changes.map((item) => item.change.path))];
      return paths.length
        ? `Updating ${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` and ${String(paths.length - 3)} more` : ''}`
        : 'Updating the design';
    }
    case 'validate':
      return 'Checking the design';
    case 'suggest_next':
      return 'Suggesting next steps';
    default:
      return name;
  }
}

/** Runs one tool call whose arguments already passed the tool's schema. */
export async function runAgentTool(
  workspace: AgentWorkspace,
  name: AgentToolName,
  args: Record<string, unknown>,
): Promise<ToolOutcome> {
  const activity = describeToolCall(name, args);
  const state = workspace.current();
  switch (name) {
    case 'list_files':
      return {
        activity,
        isError: false,
        text: json({
          sequence: state.sequence,
          files: listWorkspaceFiles(state.workspace),
        }),
      };
    case 'read_file': {
      const file = readWorkspaceFile(state.workspace, String(args.path));
      return file === null
        ? { activity, isError: true, text: json({ error: `No file ${String(args.path)}` }) }
        : {
            activity,
            isError: false,
            text: json({ sequence: state.sequence, path: args.path, content: file }),
          };
    }
    case 'get_content_profile':
      return { activity, isError: false, text: json(contentProfile(workspace.content)) };
    case 'get_route_context': {
      const context = routeContext(workspace.content, String(args.route));
      return context
        ? { activity, isError: false, text: json(context) }
        : {
            activity,
            isError: true,
            text: json({ error: `${String(args.route)} is not a page of this blog` }),
          };
    }
    case 'get_component_catalog':
      return { activity, isError: false, text: json(componentGuide()) };
    case 'apply_changes': {
      const parsed = parsePatch(String(args.patch));
      if (!parsed.ok)
        return {
          activity,
          isError: true,
          text: json({
            ok: false,
            error: `The patch could not be read: ${parsed.error}`,
            note: 'Nothing was changed. Send the whole transaction again in the patch format.',
          }),
        };
      const result = await workspace.apply({
        expectedSequence: args.expectedSequence as number,
        changes: parsed.changes.map((item) => item.change),
      });
      if (result.ok)
        return {
          activity,
          isError: false,
          accepted: {
            sequence: result.state.sequence,
            hash: result.state.hash,
            changedPaths: result.changedPaths,
          },
          diagnostics: result.diagnostics,
          text: json({
            ok: true,
            sequence: result.state.sequence,
            changed: result.changedPaths,
            warnings: compact(result.diagnostics),
          }),
        };
      return {
        activity,
        isError: true,
        diagnostics: result.diagnostics,
        text: json({
          ok: false,
          conflict: result.conflict,
          sequence: result.state.sequence,
          diagnostics: compact(result.diagnostics),
          note: 'Nothing was changed. Fix the problems and send the whole transaction again.',
        }),
      };
    }
    case 'validate': {
      const diagnostics = await workspace.validate();
      const errors = diagnostics.filter((item) => item.severity === 'error');
      return {
        activity,
        isError: false,
        diagnostics,
        text: json({
          ok: errors.length === 0,
          sequence: state.sequence,
          diagnostics: compact(diagnostics),
        }),
      };
    }
    case 'suggest_next': {
      const suggestions = cleanSuggestions(args.suggestions);
      if (suggestions.length < SUGGESTION_LIMITS.min)
        return {
          activity,
          isError: true,
          text: json({
            ok: false,
            error: `Give ${String(SUGGESTION_LIMITS.min)} to ${String(SUGGESTION_LIMITS.max)} next steps with different labels.`,
          }),
        };
      return { activity, isError: false, suggestions, text: json({ ok: true }) };
    }
  }
}

/** Narrows a model's tool name to one of the agent's tools. */
export function isAgentTool(name: string): name is AgentToolName {
  return AGENT_TOOLS.some((tool) => tool.name === name);
}
