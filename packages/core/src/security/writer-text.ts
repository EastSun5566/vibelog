import * as csstree from 'css-tree';
import { Output, TypeGuards, type Template } from 'liquidjs';
import type { DesignWorkspace } from '../design/workspace.js';
import { parseTemplateFiles } from '../templates/liquid.js';

/**
 * Where a design can put words on the page that the writer did not write (ADR-035):
 *
 * - `literal-text`: words in a template, in its HTML or as a Liquid string it outputs;
 * - `rewrite-filter`: a filter that changes one of the writer's fields (`post.title | upcase`);
 * - `css-content`: words in a CSS `content` declaration.
 *
 * UI words come from `text.*` (platform strings in the blog's language), and the writer's fields
 * are shown as written, so the bundled default design has none of these.
 */
export interface WriterTextEntry {
  kind: 'literal-text' | 'rewrite-filter' | 'css-content';
  path: string;
  text: string;
}

/** Filters that leave the writer's text as written. */
export const WRITER_TEXT_FILTERS: ReadonlySet<string> = new Set([
  'default',
  'escape',
  'escape_once',
  'lstrip',
  'rstrip',
  'size',
  'strip',
  'url_encode',
]);

/** Fields of the content that hold the writer's words: titles, descriptions, names, headings. */
const WRITER_FIELDS = new Set(['title', 'description', 'name', 'bio', 'text']);
/** Globals whose fields are not the writer's: platform strings and URLs. */
const PLATFORM_ROOTS = new Set(['text', 'nav', 'route']);
/** Filters whose arguments are put on the page. */
const TEXT_ARGUMENT_FILTERS = new Set([
  'append',
  'default',
  'join',
  'prepend',
  'replace',
  'replace_first',
  'replace_last',
  'truncate',
  'truncatewords',
]);
/** strftime directives in a `date` format; what is left of the format is put on the page. */
const DATE_DIRECTIVE = /%[-_0^#:]*\d*[a-z%]/giu;
/** The start of a fragment, query or path added to a URL. */
const URL_PART = /^[#?&/]/u;

/** An output value: a Liquid `Value`, or a filtered value in tag arguments (`cycle`). */
interface FilteredValue {
  initial: { postfix: unknown[] };
  filters: { name: string; args: unknown[] }[];
}

function isFilteredValue(token: unknown): token is FilteredValue {
  const value = token as Partial<FilteredValue> | null;
  return Array.isArray(value?.initial?.postfix) && Array.isArray(value.filters);
}

const LETTER = /\p{L}/u;

function quoted(token: unknown): string | null {
  return TypeGuards.isQuotedToken(token) ? token.content : null;
}

/** The property names of a variable reference, e.g. `post.title` → ['post', 'title']. */
function pathOf(token: unknown): string[] | null {
  if (!TypeGuards.isPropertyAccessToken(token)) return null;
  return token.props.map((prop) => quoted(prop) ?? prop.getText());
}

function children(node: Template): Template[] {
  const walk = (node as { children?: (partials: boolean, sync: boolean) => Generator }).children;
  if (!walk) return [];
  const iterator = walk.call(node, false, true);
  let step = iterator.next();
  while (!step.done) step = iterator.next();
  return Array.isArray(step.value) ? (step.value as Template[]) : [];
}

function argumentsOf(node: Template): unknown[] {
  const walk = (node as { arguments?: () => Iterable<unknown> }).arguments;
  return walk ? [...walk.call(node)] : [];
}

/** Liquid's own words in one template: strings it outputs, and filters on the writer's fields. */
function liquidEntries(path: string, nodes: Template[]): WriterTextEntry[] {
  const entries: WriterTextEntry[] = [];
  /** Variables assigned straight from a writer field. */
  const aliases = new Set<string>();
  const isWriterField = (token: unknown): boolean => {
    const names = token ? pathOf(token) : null;
    if (!names?.length) return false;
    const [root = ''] = names;
    if (PLATFORM_ROOTS.has(root)) return false;
    if (names.length === 1) return aliases.has(root);
    return WRITER_FIELDS.has(names.at(-1) ?? '');
  };
  const literal = (text: string) => {
    if (LETTER.test(text))
      entries.push({ kind: 'literal-text', path, text: text.replace(/\s+/gu, ' ').trim() });
  };
  const check = (value: FilteredValue, assignedTo?: string) => {
    // The engine's own output escaping is a filter too, named after its function: not counted.
    const filters = value.filters.filter((filter) => /^[a-z_]+$/u.test(filter.name));
    const [initial] = value.initial.postfix;
    const single = value.initial.postfix.length === 1 ? initial : undefined;
    const string = quoted(single);
    if (string !== null) literal(string);
    // A fragment, query or path added to a URL is not text on the page.
    const names = single ? pathOf(single) : null;
    const url = names?.[0] === 'nav' || names?.at(-1) === 'url';
    for (const filter of filters)
      for (const argument of filter.args) {
        const text = quoted(Array.isArray(argument) ? argument[1] : argument);
        if (text === null) continue;
        if (filter.name === 'date') literal(text.replace(DATE_DIRECTIVE, ''));
        else if (TEXT_ARGUMENT_FILTERS.has(filter.name) && !(url && URL_PART.test(text)))
          literal(text);
      }
    if (!isWriterField(single)) return;
    const changing = filters.filter((filter) => !WRITER_TEXT_FILTERS.has(filter.name));
    if (changing.length)
      entries.push({
        kind: 'rewrite-filter',
        path,
        text: [names?.join('.') ?? '', ...filters.map((filter) => filter.name)].join(' | '),
      });
    else if (assignedTo) aliases.add(assignedTo);
  };
  const visit = (list: Template[]) => {
    for (const node of list) {
      if (node instanceof Output) check(node.value);
      else {
        const key = (node as { key?: unknown }).key;
        const name = (node as { name?: unknown }).name;
        const assign = name === 'assign';
        for (const argument of argumentsOf(node)) {
          // A bare string is shown only as a named argument of `render 'card', label: "…"`; in
          // `when 'about'` it is compared, and in `cycle 'group': …` it names the group.
          const string = quoted(argument);
          if (string !== null) {
            if (name === 'render') literal(string);
          } else if (isFilteredValue(argument))
            check(argument, assign && typeof key === 'string' ? key : undefined);
        }
      }
      visit(children(node));
    }
  };
  visit(nodes);
  return entries;
}

/** Words in a template's HTML: text between tags, with Liquid, comments and entities removed. */
function htmlEntries(path: string, source: string): WriterTextEntry[] {
  const text = source
    .replace(/\{%-?\s*comment\s*-?%\}[\s\S]*?\{%-?\s*endcomment\s*-?%\}/gu, ' ')
    .replace(/\{%-?\s*#[\s\S]*?%\}/gu, ' ')
    .replace(/\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/gu, '\u0000')
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/<[!/?a-z](?:"[^"]*"|'[^']*'|[^'">])*>/giu, '\u0000')
    .replace(/&(?:#\d+|#x[\da-f]+|[a-z][\da-z]*);/giu, ' ');
  return text
    .split('\u0000')
    .map((run) => run.replace(/\s+/gu, ' ').trim())
    .filter((run) => LETTER.test(run))
    .map((run) => ({ kind: 'literal-text' as const, path, text: run }));
}

/** Words in CSS `content` declarations. */
function cssEntries(path: string, css: string): WriterTextEntry[] {
  let ast: csstree.CssNode;
  try {
    ast = csstree.parse(css, { parseCustomProperty: false });
  } catch {
    return []; // Syntax errors are reported by the stylesheet check.
  }
  const entries: WriterTextEntry[] = [];
  csstree.walk(ast, {
    visit: 'Declaration',
    enter(node: csstree.Declaration) {
      if (node.property.toLowerCase() !== 'content') return;
      csstree.walk(node.value, {
        visit: 'String',
        enter(string: csstree.StringNode) {
          if (LETTER.test(string.value))
            entries.push({ kind: 'css-content', path, text: string.value.trim() });
        },
      });
    },
  });
  return entries;
}

/**
 * Every place in a workspace that puts words on the page the writer may not have written. Parses
 * untrusted templates and CSS, so production code runs it in a render process
 * (`Renderer.writerText`).
 */
export function writerTextProfile(files: DesignWorkspace['files']): WriterTextEntry[] {
  const entries: WriterTextEntry[] = [];
  const parsed = parseTemplateFiles(files);
  for (const [path, source] of Object.entries(files)) {
    if (path.endsWith('.css')) entries.push(...cssEntries(path, source));
    if (!path.endsWith('.liquid')) continue;
    entries.push(...htmlEntries(path, source));
    const nodes = parsed.get(path);
    if (nodes) entries.push(...liquidEntries(path, nodes));
  }
  return entries;
}

/**
 * The entries in `after` that `before` does not have, by kind and text (moving the writer's own
 * words between files is not new), less words the writer gave in `request`.
 */
export function newWriterText(
  before: readonly WriterTextEntry[],
  after: readonly WriterTextEntry[],
  request: string,
): WriterTextEntry[] {
  const key = (entry: WriterTextEntry) => `${entry.kind}\n${entry.text}`;
  const known = new Set(before.map(key));
  const given = request.replace(/\s+/gu, ' ');
  return after.filter(
    (entry) =>
      !known.has(key(entry)) && !(entry.kind !== 'rewrite-filter' && given.includes(entry.text)),
  );
}
