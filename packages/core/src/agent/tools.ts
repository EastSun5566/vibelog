import { type ImageContent, type Tool } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import type { ContentSnapshot } from '../content/types.js';
import {
  listWorkspaceFiles,
  MAX_CHANGES,
  readWorkspaceFile,
  type ApplyChangesInput,
} from '../design/changes.js';
import { WORKSPACE_LIMITS } from '../design/workspace.js';
import type { InspectionResult, Viewport } from '../inspection/types.js';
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
  /**
   * Renders the current design in a browser (Phase 6). Absent when no inspector is configured;
   * rejects with a message for the agent when the inspection budget is used up.
   */
  inspect?(input: {
    routes?: string[];
    viewports?: Viewport[];
    screenshot: boolean;
  }): Promise<{ result: InspectionResult; images: ImageContent[] }>;
}

const path = Type.String({ minLength: 1, maxLength: WORKSPACE_LIMITS.maxPathLength });
const text = Type.String({ maxLength: WORKSPACE_LIMITS.maxFileBytes });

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
    description:
      'Apply changes to the design as one transaction: every change is applied, checked and rendered together, or none is. `replace` needs text that occurs exactly once in the file. Change templates and CSS that depend on each other in the same call. Returns the new sequence, or diagnostics with file, line and route.',
    parameters: Type.Object({
      expectedSequence: Type.Integer({ minimum: 0 }),
      changes: Type.Array(
        Type.Union([
          Type.Object({ type: Type.Literal('write'), path, content: text }),
          Type.Object({
            type: Type.Literal('replace'),
            path,
            oldText: Type.String({ minLength: 1, maxLength: WORKSPACE_LIMITS.maxFileBytes }),
            newText: text,
          }),
          Type.Object({ type: Type.Literal('delete'), path }),
        ]),
        { minItems: 1, maxItems: MAX_CHANGES },
      ),
    }),
  },
  {
    name: 'validate',
    description:
      'Check the current design without changing it: templates, CSS and one rendered page of each route kind.',
    parameters: Type.Object({}),
  },
] as const satisfies readonly Tool[];

/** Browser inspection: only offered when an inspector is configured (Phase 6). */
export const INSPECT_TOOL = {
  name: 'inspect_preview',
  description:
    'Render the current design in a real browser and check it: horizontal overflow, clipped text, hidden article or navigation, broken images, console errors and accessibility (contrast, names, headings). Use it after layout changes. Defaults: the home page and a post, at 390, 768 and 1440 px wide. `screenshot` adds pictures when the model can see images. Limited per generation.',
  parameters: Type.Object({
    routes: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { minItems: 1, maxItems: 4 }),
    ),
    viewports: Type.Optional(
      Type.Array(
        Type.Object({
          width: Type.Integer({ minimum: 320, maximum: 1920 }),
          height: Type.Integer({ minimum: 480, maximum: 1440 }),
        }),
        { minItems: 1, maxItems: 3 },
      ),
    ),
    screenshot: Type.Optional(Type.Boolean()),
  }),
} as const satisfies Tool;

export type AgentToolName = (typeof AGENT_TOOLS)[number]['name'] | typeof INSPECT_TOOL.name;

/**
 * `apply_changes` with the changes as one text (ADR-031): a top-level string, so
 * providers that send nested arguments whole still stream the file text.
 */
export const APPLY_PATCH_TOOL = {
  name: 'apply_changes',
  description: `Apply changes to the design as one transaction: every change is applied, checked and rendered together, or none is. Change templates and CSS that depend on each other in the same call. Returns the new sequence, or diagnostics with file, line and route.\n\nThe patch format:\n${PATCH_FORMAT}`,
  parameters: Type.Object({
    expectedSequence: Type.Integer({ minimum: 0 }),
    // A replace carries its old and its new text, so a valid patch can be twice the workspace.
    patch: Type.String({ minLength: 1, maxLength: WORKSPACE_LIMITS.maxWorkspaceBytes * 2 }),
  }),
} as const satisfies Tool;

/**
 * The tools of one run: everything, or only `apply_changes` for single-shot generation. `patch`
 * offers `apply_changes` in its text form.
 */
export function agentTools(options: {
  inspection: boolean;
  singleShot?: boolean;
  patch?: boolean;
}): Tool[] {
  const tools: Tool[] = options.patch
    ? AGENT_TOOLS.map((tool) => (tool.name === 'apply_changes' ? APPLY_PATCH_TOOL : tool))
    : [...AGENT_TOOLS];
  if (options.singleShot) return tools.filter((tool) => tool.name === 'apply_changes');
  return options.inspection ? [...tools, INSPECT_TOOL] : tools;
}

/** The changes of an `apply_changes` call in either form; a string when the patch is wrong. */
function changesOf(args: Record<string, unknown>): ApplyChangesInput['changes'] | string {
  if (typeof args.patch !== 'string') return (args.changes ?? []) as ApplyChangesInput['changes'];
  const parsed = parsePatch(args.patch);
  return parsed.ok ? parsed.changes.map((item) => item.change) : parsed.error;
}

export interface ToolOutcome {
  /** What goes back to the model. */
  text: string;
  isError: boolean;
  /** A short description of the step for the activity stream, e.g. "Updating styles/theme.css". */
  activity: string;
  /** Set when an `apply_changes` call was accepted. */
  accepted?: { sequence: number; hash: string; changedPaths: string[] };
  /** Diagnostics of an `apply_changes`, `validate` or `inspect_preview` call. */
  diagnostics?: Diagnostic[];
  /** Screenshots for a model that takes images. */
  images?: ImageContent[];
  /** Set by `inspect_preview`. */
  inspection?: InspectionResult;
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

/**
 * An inspection for the model: the same problem at several widths becomes one entry, errors
 * first, with each page's measurements.
 */
export function inspectionReport(result: InspectionResult) {
  const groups = new Map<
    string,
    {
      severity: Diagnostic['severity'];
      code: string;
      route?: string;
      message: string;
      widths: number[];
      excerpt?: string;
    }
  >();
  for (const item of result.diagnostics) {
    const match = / \((\d+)px\)$/u.exec(item.message);
    const message = match ? item.message.slice(0, match.index) : item.message;
    const key = `${item.code}|${item.route ?? ''}|${message}`;
    const group = groups.get(key) ?? {
      severity: item.severity,
      code: item.code,
      ...(item.route ? { route: item.route } : {}),
      message,
      widths: [],
      ...(item.excerpt ? { excerpt: item.excerpt.slice(0, 600) } : {}),
    };
    if (match) group.widths.push(Number(match[1]));
    groups.set(key, group);
  }
  const problems = [...groups.values()]
    .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1))
    .slice(0, MAX_DIAGNOSTICS)
    .map(({ widths, ...problem }) => ({
      ...problem,
      ...(widths.length ? { at: widths.map((width) => `${String(width)}px`).join(', ') } : {}),
    }));
  const errors = result.diagnostics.filter((item) => item.severity === 'error').length;
  return {
    ok: errors === 0,
    sequence: result.sequence,
    errors,
    warnings: result.diagnostics.length - errors,
    problems,
    pages: result.pages.map((page) => ({
      route: page.route,
      width: page.viewport.width,
      documentWidth: page.metrics.documentWidth,
      nodes: page.metrics.nodeCount,
      brokenImages: page.metrics.brokenImageCount,
    })),
    screenshots: result.screenshots.map(
      (shot) => `${shot.route} at ${String(shot.viewport.width)}px`,
    ),
  };
}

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
      const found = changesOf(args);
      const changes = Array.isArray(found) ? found : [];
      const paths = [...new Set(changes.map((change) => String(change.path)))];
      return paths.length
        ? `Updating ${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` and ${String(paths.length - 3)} more` : ''}`
        : 'Updating the design';
    }
    case 'validate':
      return 'Checking the design';
    case 'inspect_preview':
      return 'Checking the pages in a browser';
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
      const changes = changesOf(args);
      if (typeof changes === 'string')
        return {
          activity,
          isError: true,
          text: json({
            ok: false,
            error: `The patch could not be read: ${changes}`,
            note: 'Nothing was changed. Send the whole transaction again in the patch format.',
          }),
        };
      const result = await workspace.apply({
        expectedSequence: args.expectedSequence as number,
        changes,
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
    case 'inspect_preview': {
      if (!workspace.inspect)
        return {
          activity,
          isError: true,
          text: json({ error: 'Browser inspection is not available' }),
        };
      try {
        const { result, images } = await workspace.inspect({
          routes: args.routes as string[] | undefined,
          viewports: args.viewports as Viewport[] | undefined,
          screenshot: args.screenshot === true,
        });
        return {
          activity,
          isError: false,
          diagnostics: result.diagnostics,
          inspection: result,
          images,
          text: json(inspectionReport(result)),
        };
      } catch (cause) {
        return {
          activity,
          isError: true,
          text: json({ error: cause instanceof Error ? cause.message : String(cause) }),
        };
      }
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
  }
}

/** Narrows a model's tool name to one of the agent's tools. */
export function isAgentTool(name: string): name is AgentToolName {
  return name === INSPECT_TOOL.name || AGENT_TOOLS.some((tool) => tool.name === name);
}
