import { Liquid, RenderTag, type TagToken, type TopLevelToken, type Template } from 'liquidjs';
import type { Parser } from 'liquidjs';
import { error, type Diagnostic } from '../shared/diagnostics.js';
import { WORKSPACE_LIMITS } from '../design/workspace.js';

/** Liquid tags a design may use. Everything else (include, layout, raw, liquid, echo…) is removed. */
export const ALLOWED_TAGS: ReadonlySet<string> = new Set([
  'assign',
  'capture',
  'case',
  'comment',
  '#',
  'for',
  'break',
  'continue',
  'cycle',
  'if',
  'unless',
  'render',
]);

/** Pure, deterministic filters. `raw`, expression filters, `sample` and `inspect` are removed. */
export const ALLOWED_FILTERS: ReadonlySet<string> = new Set([
  'abs',
  'append',
  'at_least',
  'at_most',
  'capitalize',
  'ceil',
  'compact',
  'concat',
  'date',
  'date_to_xmlschema',
  'default',
  'divided_by',
  'downcase',
  'escape',
  'escape_once',
  'first',
  'floor',
  'join',
  'last',
  'lstrip',
  'map',
  'minus',
  'modulo',
  'plus',
  'prepend',
  'remove',
  'remove_first',
  'remove_last',
  'replace',
  'replace_first',
  'replace_last',
  'reverse',
  'round',
  'rstrip',
  'size',
  'slice',
  'sort',
  'sort_natural',
  'split',
  'strip',
  'strip_html',
  'strip_newlines',
  'times',
  'truncate',
  'truncatewords',
  'uniq',
  'upcase',
  'url_encode',
  'where',
]);

export const TEMPLATE_LIMITS = {
  /** Characters parsed in one parse() call. */
  parseLimit: 1_000_000,
  /** Milliseconds for one render() call. Cooperative; workers enforce a hard stop. */
  renderLimit: 500,
  /** Units of LiquidJS memory accounting per render. */
  memoryLimit: 50_000_000,
  /** Characters of HTML one template render may produce. */
  outputLimit: 2_000_000,
} as const;

interface ParseRecorder {
  references: string[];
  dynamic: boolean;
}

let recorder: ParseRecorder | null = null;

/** `render` with a literal path only, recorded so the workspace graph can be checked. */
class StaticRenderTag extends RenderTag {
  constructor(token: TagToken, remain: TopLevelToken[], liquid: Liquid, parser: Parser) {
    super(token, remain, liquid, parser);
    const scope = this.partialScope();
    if (!scope) {
      if (recorder) recorder.dynamic = true;
      throw new Error(
        "render needs a quoted file path, e.g. {% render 'components/card.liquid' %}",
      );
    }
    recorder?.references.push(scope.name);
  }
}

function createEngine(templates: Record<string, string>): Liquid {
  const engine = new Liquid({
    templates,
    extname: '',
    cache: true,
    strictVariables: true,
    strictFilters: true,
    lenientIf: true,
    ownPropertyOnly: true,
    jsTruthy: false,
    outputEscape: 'escape',
    timezoneOffset: 0,
    preserveTimezones: false,
    dynamicPartials: true,
    relativeReference: false,
    jekyllInclude: false,
    parseLimit: TEMPLATE_LIMITS.parseLimit,
    renderLimit: TEMPLATE_LIMITS.renderLimit,
    memoryLimit: TEMPLATE_LIMITS.memoryLimit,
  });
  for (const name of Object.keys(engine.tags))
    if (!ALLOWED_TAGS.has(name)) Reflect.deleteProperty(engine.tags, name);
  for (const name of Object.keys(engine.filters))
    if (!ALLOWED_FILTERS.has(name)) Reflect.deleteProperty(engine.filters, name);
  engine.registerTag('render', StaticRenderTag);
  return engine;
}

interface LiquidLikeError {
  message: string;
  token?: { file?: string; input?: string; getPosition?: () => number[] };
}

/**
 * The workspace file a token came from. Templates are rendered from memory, so LiquidJS knows no
 * file name; the token's source text identifies it, preferring the template being rendered when
 * two files have the same text.
 */
function fileOf(
  token: LiquidLikeError['token'],
  fallbackPath: string,
  sources: Record<string, string>,
): string {
  if (token?.file) return token.file;
  const input = token?.input;
  if (input === undefined || sources[fallbackPath] === input) return fallbackPath;
  return Object.keys(sources).find((path) => sources[path] === input) ?? fallbackPath;
}

/**
 * Turns a LiquidJS error into a diagnostic with the file and position of the failing tag or
 * output, which may be inside a partial. LiquidJS appends `, file:…, line:…, col:…` to messages;
 * that moves into fields of its own.
 */
export function templateDiagnostic(
  code: string,
  cause: unknown,
  fallbackPath: string,
  sources: Record<string, string> = {},
): Diagnostic {
  if (!(cause instanceof Error)) return error(code, 'Template failed', fallbackPath);
  const { message, token } = cause as LiquidLikeError;
  const position = token?.getPosition?.();
  const text = (message.split('\n')[0] ?? 'Template failed').replace(
    /(?:,\s*(?:file|line|col):[^,]*)+$/u,
    '',
  );
  return error(code, text || 'Template failed', fileOf(token, fallbackPath, sources), {
    line: position?.[0],
    column: position?.[1],
  });
}

export interface CompiledTemplates {
  /** Renders a workspace template with plain-data scope and globals. */
  render(
    path: string,
    scope: Record<string, unknown>,
    globals: Record<string, unknown>,
  ): Promise<string>;
  /** Root variable names each template reads, for binding checks. */
  globalsOf(path: string): string[];
  /** A diagnostic for an error thrown by `render(path, …)`, located in the failing partial. */
  diagnose(code: string, cause: unknown, path: string): Diagnostic;
}

function cycleFrom(graph: Map<string, string[]>, start: string): string[] | null {
  const stack: string[] = [];
  const onStack = new Set<string>();
  const done = new Set<string>();
  const visit = (node: string): string[] | null => {
    if (onStack.has(node)) return [...stack.slice(stack.indexOf(node)), node];
    if (done.has(node)) return null;
    stack.push(node);
    onStack.add(node);
    for (const next of graph.get(node) ?? []) {
      const found = visit(next);
      if (found) return found;
    }
    stack.pop();
    onStack.delete(node);
    done.add(node);
    return null;
  };
  return visit(start);
}

function depthFrom(
  graph: Map<string, string[]>,
  start: string,
  memo = new Map<string, number>(),
): number {
  const known = memo.get(start);
  if (known !== undefined) return known;
  memo.set(start, 1);
  const depth =
    1 + Math.max(0, ...(graph.get(start) ?? []).map((next) => depthFrom(graph, next, memo)));
  memo.set(start, depth);
  return depth;
}

/** The parsed templates of a workspace, for static checks; files that do not parse are left out. */
export function parseTemplateFiles(
  files: Readonly<Record<string, string>>,
): Map<string, Template[]> {
  const sources = Object.fromEntries(
    Object.entries(files).filter(([path]) => path.endsWith('.liquid')),
  );
  const engine = createEngine(sources);
  const parsed = new Map<string, Template[]>();
  for (const [path, source] of Object.entries(sources))
    try {
      parsed.set(path, engine.parse(source, path));
    } catch {
      // Syntax errors are reported by compileTemplates.
    }
  return parsed;
}

/**
 * Parses every `.liquid` file of a workspace with the restricted engine and checks the partial
 * graph: literal paths only, every referenced file exists, no cycles, bounded nesting.
 */
export function compileTemplates(files: Readonly<Record<string, string>>): {
  templates: CompiledTemplates | null;
  diagnostics: Diagnostic[];
} {
  const sources = Object.fromEntries(
    Object.entries(files).filter(([path]) => path.endsWith('.liquid')),
  );
  const engine = createEngine(sources);
  const diagnostics: Diagnostic[] = [];
  const parsed = new Map<string, Template[]>();
  const graph = new Map<string, string[]>();
  for (const [path, source] of Object.entries(sources)) {
    recorder = { references: [], dynamic: false };
    try {
      parsed.set(path, engine.parse(source, path));
    } catch (cause) {
      diagnostics.push(templateDiagnostic('template.syntax', cause, path, sources));
    } finally {
      graph.set(path, recorder.references);
      recorder = null;
    }
  }
  for (const [path, references] of graph)
    for (const reference of references)
      if (!(reference in sources))
        diagnostics.push(error('template.missing-partial', `${reference} does not exist`, path));
  for (const path of graph.keys()) {
    const cycle = cycleFrom(graph, path);
    if (cycle) {
      diagnostics.push(
        error(
          'template.recursive-partial',
          `Partials render each other: ${cycle.join(' → ')}`,
          path,
        ),
      );
      break;
    }
  }
  if (!diagnostics.some((item) => item.code === 'template.recursive-partial'))
    for (const path of graph.keys())
      if (depthFrom(graph, path) > WORKSPACE_LIMITS.maxTemplateNesting)
        diagnostics.push(
          error(
            'template.too-deep',
            `More than ${String(WORKSPACE_LIMITS.maxTemplateNesting)} nested partials`,
            path,
          ),
        );
  if (diagnostics.length) return { templates: null, diagnostics };

  return {
    diagnostics,
    templates: {
      async render(path, scope, globals) {
        const template = parsed.get(path);
        if (!template) throw new Error(`Unknown template ${path}`);
        const output: unknown = await engine.render(template, scope, { globals });
        const html = String(output);
        if (html.length > TEMPLATE_LIMITS.outputLimit)
          throw new Error('Template output is too large');
        return html;
      },
      globalsOf(path) {
        const template = parsed.get(path);
        return template ? engine.globalVariablesSync(template, { partials: true }) : [];
      },
      diagnose(code, cause, path) {
        return templateDiagnostic(code, cause, path, sources);
      },
    },
  };
}
