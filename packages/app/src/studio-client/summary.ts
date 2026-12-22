/**
 * What changed between two versions of a design, in the writer's terms (ADR-041). Every line is
 * read from the files themselves, never from what the AI says it did. An element is named only
 * when its selector says what it is: anything else is shown as the selector.
 */
import { PREVIOUS_FONT_STACKS } from '@vibelog/core/style';
import {
  cssRules,
  declarations,
  designChanges,
  isToken,
  matchable,
  rootTokens,
  selectorParts,
  type CssRule,
  type DesignChanges,
  type RuleChange,
  type TokenChange,
} from './rules.js';
import { FONTS, NEUTRALS, readKnobs, readStyle, stylesheetOf, THEMES } from './style.js';
import type { FontKey, Mode } from './style.js';

type Files = Readonly<Record<string, string>>;

/** A piece of a label; `code` for a selector or a token shown as written. */
export interface LabelPart {
  text: string;
  code?: boolean;
}

/** One thing about the line's subject, e.g. `text size 1.3rem → 1.6rem`. */
export interface SummaryDetail {
  text: string;
  from?: string;
  to?: string;
  /** The values are colors. */
  color?: boolean;
}

export interface SummaryLine {
  key: string;
  label: LabelPart[];
  details: SummaryDetail[];
  /** Selectors of the elements it affects, for the preview to outline; none for layout files. */
  selectors: string[];
  /** Root tokens those elements must follow: other rules may set the same property for some. */
  tokens: string[];
  /** The changed rules it tells about: indexes into `DesignChanges.rules`. */
  rules: number[];
}

export interface DesignSummary {
  changes: DesignChanges;
  lines: SummaryLine[];
}

/** How many details one line lists before "and N more". */
const MAX_DETAILS = 4;
/** A longer value says little to a reader: the line then only says that it changed. */
const MAX_VALUE = 24;

// ---- Names. ----

/** Classes with a known meaning: the platform's own markup and the default design's. */
const CLASSES: Readonly<Record<string, string>> = {
  'vibe-post-content': 'Post text',
  prose: 'Post text',
  'vibe-toc': 'Table of contents',
  'vibe-tag-list': 'Tag lists',
  'vibe-pagination': 'Page links',
  'vibe-post-navigation': 'Previous and next links',
  'vibe-search': 'Search',
  'vibe-code': 'Code blocks',
  'vibe-skip-link': 'Skip link',
  'vibe-rss-link': 'RSS link',
  'site-shell': 'Page frame',
  'site-header': 'Header',
  'site-title': 'Blog title',
  'site-nav': 'Menu',
  'site-main': 'Main area',
  'site-footer': 'Footer',
  intro: 'Home page intro',
  'intro-description': 'Blog description',
  'page-heading': 'Page headings',
  'section-heading': 'Section headings',
  'post-list': 'Post list',
  'post-card': 'Post cards',
  'post-card-title': 'Post titles in lists',
  'post-card-meta': 'Dates in post lists',
  'post-card-description': 'Post descriptions in lists',
  'article-header': 'Post header',
  'article-meta': 'Post date line',
  'article-aside': 'Post sidebar',
  'reading-layout': 'Post page columns',
  'tag-index': 'Tag index',
  'tag-count': 'Post counts of tags',
  callout: 'Callouts',
  'callout-title': 'Callout titles',
};
const TAGS: Readonly<Record<string, string>> = {
  html: 'Whole page',
  body: 'Whole page',
  ':root': 'Whole page',
  h1: 'Page titles',
  h2: 'Headings (h2)',
  h3: 'Headings (h3)',
  h4: 'Headings (h4)',
  h5: 'Headings (h5)',
  h6: 'Headings (h6)',
  a: 'Links',
  p: 'Paragraphs',
  ul: 'Lists',
  ol: 'Lists',
  li: 'List items',
  img: 'Images',
  figure: 'Images',
  figcaption: 'Image captions',
  pre: 'Code blocks',
  code: 'Code',
  blockquote: 'Quotes',
  table: 'Tables',
  th: 'Table headers',
  td: 'Table cells',
  hr: 'Dividers',
  time: 'Dates',
  mark: 'Highlighted text',
  button: 'Buttons',
  input: 'Input fields',
  header: 'Header',
  footer: 'Footer',
  nav: 'Menu',
  main: 'Main area',
};
/** Where an element is, after its own name: "Links in the menu". */
const PLACES: Readonly<Record<string, string>> = {
  '.vibe-post-content': 'in posts',
  '.prose': 'in posts',
  '.vibe-toc': 'in the table of contents',
  '.vibe-tag-list': 'in tag lists',
  '.site-nav': 'in the menu',
  nav: 'in the menu',
  '.site-header': 'in the header',
  header: 'in the header',
  '.site-footer': 'in the footer',
  footer: 'in the footer',
  '.site-title': 'in the blog title',
  '.post-list': 'in the post list',
  '.post-card': 'in post cards',
  '.post-card-title': 'in post titles',
  '.post-card-meta': 'in post dates',
  '.article-header': 'in the post header',
  '.article-meta': 'in the post date line',
  '.article-aside': 'in the post sidebar',
  '.intro': 'in the home page intro',
  '.page-heading': 'in page headings',
  '.callout': 'in callouts',
  '.tag-index': 'in the tag index',
};
/** Ancestors that add nothing: every element is inside them. */
const EVERYWHERE = new Set(['html', 'body', 'main', ':root', '.site-shell', '.site-main']);
const HOVER = /:hover$/u;
const FOCUS = /:focus(?:-visible|-within)?$/u;
const SIMPLE = /^(?:[a-z][a-z0-9]*|:root|\.[\w-]+)$/u;

interface Name {
  part: LabelPart;
  /** A state such as "when pointed at"; '' at rest. */
  state: string;
}

const known = (map: Readonly<Record<string, string>>, key: string): string | undefined =>
  Object.hasOwn(map, key) ? map[key] : undefined;

/** The name of one selector (no commas), or the selector itself when it does not say. */
function nameOf(selector: string): Name {
  const state = selector.endsWith(':hover')
    ? 'when pointed at'
    : FOCUS.test(selector)
      ? 'when focused'
      : '';
  const plain = selector.replace(HOVER, '').replace(FOCUS, '');
  const written: Name = { part: { text: selector, code: true }, state: '' };
  const steps = plain.split(/\s*>\s*|\s+/u);
  // Only plain tags and classes are read: an attribute, a sibling or `:not()` narrows the
  // selector in a way a name would hide.
  if (!steps.every((step) => SIMPLE.test(step))) return written;
  const subject = steps.pop() ?? '';
  const own = subject.startsWith('.') ? known(CLASSES, subject.slice(1)) : known(TAGS, subject);
  if (!own) return written;
  const around = steps.filter((step) => !EVERYWHERE.has(step));
  if (!around.length) return { part: { text: own }, state };
  if (!around.every((step) => known(PLACES, step))) return written;
  // A class names its element by itself: `.post-list .post-card` is still a post card.
  const place = subject.startsWith('.') ? '' : ` ${known(PLACES, around.at(-1) ?? '') ?? ''}`;
  return { part: { text: own + place }, state };
}

/** When a rule applies, for the at-rules a writer can picture; '' always, else as written. */
function contextOf(context: string): LabelPart | null {
  if (!context) return null;
  const width = /^@media \((max|min)-width:\s*([\d.]+)(px|rem|em)\)$/u.exec(context);
  if (width) {
    const pixels = Number(width[2]) * (width[3] === 'px' ? 1 : 16);
    if (width[1] === 'max' && pixels <= 1024) return { text: 'on small screens' };
    if (width[1] === 'min' && pixels >= 480) return { text: 'on wide screens' };
  }
  if (/^@media \(prefers-color-scheme:\s*dark\)$/u.test(context)) return { text: 'in dark mode' };
  if (/^@media \(prefers-reduced-motion:\s*reduce\)$/u.test(context))
    return { text: 'with reduced motion' };
  if (context === '@media print') return { text: 'when printed' };
  return { text: context, code: true };
}

const joined = (names: readonly LabelPart[]): LabelPart[] =>
  names.flatMap((name, index) =>
    index === 0 ? [name] : [{ text: index === names.length - 1 ? ' and ' : ', ' }, name],
  );

/** What a rule styles, with its state and context, e.g. "Links in the menu, when pointed at". */
function labelOf(rule: CssRule): { label: LabelPart[]; named: boolean } {
  const names = selectorParts(rule.selector).map(nameOf);
  const unique = [...new Map(names.map((name) => [name.part.text, name])).values()];
  const states = new Set(names.map((name) => name.state));
  const [state] = states;
  // One name cannot speak for a list whose items are in different states.
  const readable = states.size === 1 && unique.length <= 3;
  const label = readable
    ? joined(unique.map((name) => name.part))
    : [{ text: rule.selector, code: true }];
  if (readable && state) label.push({ text: ` ${state}` });
  const context = contextOf(rule.context);
  if (context) label.push({ text: ' ' }, context);
  return { label, named: label.every((part) => !part.code) };
}

// ---- Values. ----

const FONT_KEYS = Object.keys(FONTS) as FontKey[];
const spaces = (value: string) => value.replace(/\s+/gu, ' ').trim();
const same = (left: string | undefined, right: string | undefined) =>
  left !== undefined &&
  right !== undefined &&
  spaces(left).toLowerCase() === spaces(right).toLowerCase();

/** A font stack by the panel's name for it, else its first family. */
function fontName(stack: string): string {
  const key = FONT_KEYS.find(
    (item) =>
      same(FONTS[item].stack, stack) ||
      PREVIOUS_FONT_STACKS[item]?.some((previous) => same(previous, stack)),
  );
  if (key) return FONTS[key].label;
  return (stack.split(',')[0] ?? stack).trim().replace(/^(["'])(.*)\1$/u, '$2');
}

/** A value with its root tokens written in, as far as they are known. */
function resolved(value: string, tokens: ReadonlyMap<string, string>): string {
  let text = value;
  for (let depth = 0; depth < 8 && text.includes('var('); depth += 1) {
    const next = text.replace(
      /var\(\s*(--[\w-]+)\s*(?:,[^()]*)?\)/gu,
      (whole, name: string) => tokens.get(name) ?? whole,
    );
    if (next === text) break;
    text = next;
  }
  return spaces(text.replace(/!important/giu, ''));
}

type Kind = 'value' | 'color' | 'font' | 'edge' | 'plain';
/** Properties in the writer's words; `plain` ones only say that they changed. */
const PROPERTIES: readonly (readonly [RegExp, string, Kind])[] = [
  [/^font-size$/u, 'text size', 'value'],
  [/^line-height$/u, 'line spacing', 'value'],
  [/^font-weight$/u, 'text weight', 'value'],
  [/^font-family$/u, 'typeface', 'font'],
  [/^font-style$/u, 'text style', 'value'],
  [/^letter-spacing$/u, 'letter spacing', 'value'],
  [/^text-align$/u, 'text alignment', 'value'],
  [/^text-transform$/u, 'letter case', 'value'],
  [/^text-decoration/u, 'underline', 'plain'],
  [/^color$/u, 'color', 'color'],
  [/^background(?:-color)?$/u, 'background', 'color'],
  [/^background-/u, 'background', 'plain'],
  [/^border(?:-\w+)*-radius$/u, 'corner rounding', 'value'],
  [/^border-(?:collapse|spacing)$/u, 'table borders', 'plain'],
  // A color or width alone neither adds nor removes the line it belongs to.
  [/^border-(?:[\w-]+-)?(?:color|style|width)$/u, 'border', 'plain'],
  [/^outline-/u, 'outline', 'plain'],
  [/^border/u, 'border', 'edge'],
  [/^outline/u, 'outline', 'edge'],
  [/^box-shadow$/u, 'shadow', 'edge'],
  [/^(?:padding|margin|(?:row-|column-)?gap)/u, 'spacing', 'plain'],
  [/^(?:max-|min-)?(?:width|inline-size)$/u, 'width', 'value'],
  [/^(?:max-|min-)?(?:height|block-size)$/u, 'height', 'value'],
  [
    /^(?:display|position|inset|top|right|bottom|left|float|order|columns|grid|flex|align|justify|place)/u,
    'arrangement',
    'plain',
  ],
  [/^(?:transition|animation|transform)/u, 'motion', 'plain'],
  [/^opacity$/u, 'opacity', 'value'],
  [/^list-style/u, 'list markers', 'plain'],
];
const NOTHING = /^(?:none|0(?:px)?)$/u;
const COLOR = /^(?:#[0-9a-f]{3,8}|(?:rgb|hsl|hwb|lab|lch|oklab|oklch)a?\([^()]*\))$/iu;

interface PropertyChange {
  text: string;
  kind: Kind;
  from: string | undefined;
  to: string | undefined;
}

function describe(change: PropertyChange): SummaryDetail {
  const { text, kind } = change;
  const from = kind === 'font' && change.from ? fontName(change.from) : change.from;
  const to = kind === 'font' && change.to ? fontName(change.to) : change.to;
  if (kind === 'edge') {
    const had = from !== undefined && !NOTHING.test(from);
    const has = to !== undefined && !NOTHING.test(to);
    if (had !== has) return { text: `${text} ${has ? 'added' : 'removed'}` };
    return { text: `${text} changed` };
  }
  if (to === undefined) return { text: `${text} no longer set` };
  const short = (value: string | undefined) =>
    value !== undefined && value.length <= MAX_VALUE && !value.includes('var(');
  const color = kind === 'color';
  const shown = (value: string | undefined) => short(value) && (!color || COLOR.test(value ?? ''));
  if (kind === 'plain' || !shown(to) || from === to) return { text: `${text} changed` };
  if (from !== undefined && !shown(from)) return { text: `${text} changed` };
  return {
    text,
    ...(from === undefined ? {} : { from }),
    to: to ?? '',
    ...(color ? { color } : {}),
  };
}

/** What changed in one rule, property by property; values that come out equal are left out. */
function propertyChanges(
  item: RuleChange,
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): PropertyChange[] {
  const root = /^(?:html)?:root$/u.test(item.selector) && !item.context;
  const read = (rule: CssRule | null) =>
    rule ? declarations(rule.body) : new Map<string, string>();
  const was = read(item.previous);
  const is = read(item.change === 'removed' ? null : item.rule);
  return [...new Set([...was.keys(), ...is.keys()])].flatMap((property) => {
    if (root && isToken(property)) return [];
    const old = was.get(property);
    const now = is.get(property);
    if (old === now) return [];
    const from = old === undefined ? undefined : resolved(old, before);
    const to = now === undefined ? undefined : resolved(now, after);
    if (from === to) return [];
    const [, text, kind] = PROPERTIES.find(([pattern]) => pattern.test(property)) ?? [
      null,
      property,
      'value' as const,
    ];
    return [{ text, kind, from, to }];
  });
}

/** One detail per aspect: two paddings and a margin are "spacing changed". */
function details(changes: readonly PropertyChange[]): SummaryDetail[] {
  const byText = new Map<string, PropertyChange[]>();
  for (const change of changes)
    byText.set(change.text, [...(byText.get(change.text) ?? []), change]);
  const all = [...byText].map(([text, items]): SummaryDetail => {
    const [first] = items;
    return items.length === 1 && first ? describe(first) : { text: `${text} changed` };
  });
  return all.length <= MAX_DETAILS
    ? all
    : [
        ...all.slice(0, MAX_DETAILS - 1),
        { text: `${String(all.length - MAX_DETAILS + 1)} more changes` },
      ];
}

// ---- Tokens. ----

const TOKENS: Readonly<Record<string, string>> = {
  '--content-width': 'Column width',
  '--wide-width': 'Page width',
  '--radius': 'Corner rounding',
};
const PALETTE: readonly (readonly [string, string])[] = [
  ['--background', 'background'],
  ['--surface', 'raised areas'],
  ['--text', 'text'],
  ['--muted', 'secondary text'],
  ['--border', 'borders'],
];
const MODES: Readonly<Record<Mode, string>> = { light: 'Light', dark: 'Dark' };

function valueDetail(change: TokenChange, color: boolean): SummaryDetail {
  const from = change.before ?? undefined;
  const to = change.after ?? undefined;
  return describe({ text: '', kind: color ? 'color' : 'value', from, to });
}
/** `describe` for a line whose label is already the subject: "changed", not " changed". */
const alone = (detail: SummaryDetail): SummaryDetail => ({ ...detail, text: detail.text.trim() });

const themeOf = (key: string | null | undefined) => THEMES.find((theme) => theme.key === key);

/** Selectors of the rules that read one of these root tokens, directly or through another. */
function readers(
  names: readonly string[],
  rules: readonly CssRule[],
  tokens: ReadonlyMap<string, string>,
): string[] {
  const wanted = new Set(names);
  for (let size = -1; size !== wanted.size;) {
    size = wanted.size;
    for (const [name, value] of tokens)
      if ([...value.matchAll(/var\(\s*(--[\w-]+)/gu)].some((match) => wanted.has(match[1] ?? '')))
        wanted.add(name);
  }
  return outlined(rules.filter((rule) => rule.tokens.some((token) => wanted.has(token))));
}

const outlined = (rules: readonly CssRule[]) => [
  ...new Set(
    rules
      .filter((rule) => matchable(rule) && !/^(?:html)?:root$/u.test(rule.selector))
      .map((rule) => rule.selector),
  ),
];

// ---- Layout files. ----

const LAYOUTS: Readonly<Record<string, string>> = {
  'layout.liquid': 'page frame',
  'templates/home.liquid': 'home page',
  'templates/post.liquid': 'post page',
  'templates/archive.liquid': 'archive page',
  'templates/tag.liquid': 'tag pages',
  'templates/tags.liquid': 'tag index',
  'templates/search.liquid': 'search page',
  'templates/404.liquid': 'not-found page',
  'components/header.liquid': 'header',
  'components/footer.liquid': 'footer',
  'components/post-card.liquid': 'post cards',
};

function layoutLine(files: readonly string[], before: Files, after: Files): SummaryLine[] {
  const liquid = files.filter((path) => path !== 'manifest.json');
  if (!liquid.length) return [];
  const all = liquid.map((path): SummaryDetail => {
    const name = known(LAYOUTS, path) ?? path;
    const verb =
      before[path] === undefined ? 'added' : after[path] === undefined ? 'removed' : 'changed';
    return { text: `${name} ${verb}` };
  });
  return [
    {
      key: 'layout',
      label: [{ text: 'Layout' }],
      details: all,
      selectors: [],
      tokens: [],
      rules: [],
    },
  ];
}

/**
 * The lines of a summary, the most telling first: the look (theme, colors, typeface, widths),
 * layout files, rules of elements it can name, then the rest as written.
 */
export function summarize(before: Files, after: Files): DesignSummary {
  const changes = designChanges(before, after);
  const lines: SummaryLine[] = [];
  const rest: SummaryLine[] = [];
  const main = stylesheetOf(after);
  const rulesOf = (files: Files) =>
    Object.keys(files)
      .filter((path) => path.endsWith('.css'))
      .sort()
      .flatMap((path) => cssRules(path, files[path] ?? ''));
  const nowRules = rulesOf(after);
  const oldTokens = rootTokens(rulesOf(before));
  const nowTokens = rootTokens(nowRules);
  const affected = (names: readonly string[]) => readers(names, nowRules, nowTokens);

  // ---- The look. ----
  let tokens = changes.tokens;
  const take = (wanted: (change: TokenChange) => boolean) => {
    const taken = tokens.filter(wanted);
    tokens = tokens.filter((change) => !taken.includes(change));
    return taken;
  };
  const was = readStyle(before[stylesheetOf(before)] ?? '');
  const is = readStyle(after[main] ?? '');
  const theme = themeOf(is?.theme);
  const token = (name: string) => (change: TokenChange) =>
    change.path === main && change.name === name;
  if (was && is && theme && was.theme !== theme.key) {
    const taken = take(
      (change) =>
        change.path === main && same(change.after ?? undefined, theme.values[change.name]),
    );
    if (taken.length)
      lines.push({
        key: 'theme',
        label: [{ text: 'Theme' }],
        details: [{ text: '', from: themeOf(was.theme)?.label ?? 'Custom', to: theme.label }],
        selectors: ['body'],
        tokens: [],
        rules: [],
      });
  } else if (was && is && was.mode !== is.mode) {
    const neutral = NEUTRALS[is.mode];
    take((change) => change.path === main && same(change.after ?? undefined, neutral[change.name]));
    lines.push({
      key: 'mode',
      label: [{ text: 'Light or dark' }],
      details: [{ text: '', from: MODES[was.mode], to: MODES[is.mode] }],
      selectors: ['body'],
      tokens: [],
      rules: [],
    });
  }
  const palette = PALETTE.flatMap(([name, text]) =>
    take(token(name)).map((change) => {
      const detail = valueDetail(change, true);
      return { name, detail: { ...detail, text: `${text}${detail.text}` } };
    }),
  );
  if (palette.length)
    lines.push({
      key: 'colors',
      label: [{ text: 'Colors' }],
      details: palette.map((item) => item.detail),
      selectors: affected(palette.map((item) => item.name)),
      tokens: palette.map((item) => item.name),
      rules: [],
    });
  for (const change of take(token('--accent')))
    lines.push({
      key: 'accent',
      label: [{ text: 'Links and highlights' }],
      details: [alone(valueDetail(change, true))],
      selectors: affected([change.name]),
      tokens: [change.name],
      rules: [],
    });
  for (const [name, text] of [
    ['--font-body', 'Typeface'],
    ['--font-heading', 'Heading typeface'],
    ['--font-mono', 'Code typeface'],
  ] as const)
    for (const change of take(token(name)))
      lines.push({
        key: name,
        label: [{ text }],
        details: [
          alone(
            describe({
              text: '',
              kind: 'font',
              from: change.before ?? undefined,
              to: change.after ?? undefined,
            }),
          ),
        ],
        selectors: affected([name]),
        tokens: [name],
        rules: [],
      });

  // ---- Knobs, widths and other tokens. ----
  const knobsBefore = readKnobs(before['manifest.json']);
  const knobsAfter = readKnobs(after['manifest.json']);
  for (const change of tokens) {
    const knob =
      change.path === main
        ? [...knobsAfter, ...knobsBefore].find((item) => item.token === change.name)
        : undefined;
    const text = knob?.label ?? (change.path === main ? known(TOKENS, change.name) : undefined);
    const color = [change.before, change.after].some((value) => value && COLOR.test(value));
    (text ? lines : rest).push({
      key: `${change.path}:${change.name}`,
      label: [text ? { text } : { text: change.name, code: true }],
      details: [alone(valueDetail(change, color))],
      selectors: affected([change.name]),
      tokens: [change.name],
      rules: [],
    });
  }
  const added = knobsAfter.filter((knob) => !knobsBefore.some((item) => item.token === knob.token));
  const removed = knobsBefore.filter(
    (knob) => !knobsAfter.some((item) => item.token === knob.token),
  );
  if (added.length || removed.length)
    lines.push({
      key: 'knobs',
      label: [{ text: 'Sliders in Style' }],
      details: [
        ...added.map((knob) => ({ text: `${knob.label} added` })),
        ...removed.map((knob) => ({ text: `${knob.label} removed` })),
      ],
      selectors: [],
      tokens: [],
      rules: [],
    });

  lines.push(...layoutLine(changes.files, before, after));

  // ---- Rules, one line per element. ----
  interface Group extends Pick<SummaryLine, 'key' | 'label' | 'rules'> {
    named: boolean;
    from: CssRule[];
    changes: PropertyChange[];
    /** Every rule of the group is gone, and no other rule for the same selector is left. */
    gone: boolean;
  }
  const groups = new Map<string, Group>();
  const quiet = new Set<string>();
  changes.rules.forEach((item, index) => {
    const found = propertyChanges(item, oldTokens, nowTokens);
    if (!found.length) {
      quiet.add(item.path);
      return;
    }
    const { label, named } = labelOf(item.rule);
    const key = label.map((part) => part.text).join('');
    const group = groups.get(key) ?? {
      key: `rule:${key}`,
      label,
      named,
      rules: [],
      from: [],
      changes: [],
      gone: true,
    };
    group.rules.push(index);
    group.from.push(item.rule);
    group.changes.push(...found);
    group.gone &&=
      item.change === 'removed' &&
      !nowRules.some((rule) => rule.selector === item.selector && rule.context === item.context);
    groups.set(key, group);
  });
  const late: SummaryLine[] = [];
  for (const group of groups.values()) {
    const line: SummaryLine = {
      key: group.key,
      label: group.label,
      details: group.gone ? [{ text: 'styles removed' }] : details(group.changes),
      selectors: outlined(group.from),
      tokens: [],
      rules: group.rules,
    };
    (group.gone ? late : group.named ? lines : rest).push(line);
  }
  lines.push(...rest, ...late);

  // ---- What the lines above do not cover, said plainly. ----
  const told = new Set([
    ...changes.tokens.map((change) => change.path),
    ...changes.rules.map((change) => change.path),
  ]);
  const silent = Object.keys({ ...before, ...after }).some(
    (path) =>
      path.endsWith('.css') && before[path] !== after[path] && (!told.has(path) || quiet.has(path)),
  );
  if (silent)
    lines.push({
      key: 'other',
      label: [{ text: 'Other stylesheet edits' }],
      details: [{ text: 'comments, order, animations or the same values written differently' }],
      selectors: [],
      tokens: [],
      rules: [],
    });
  if (changes.files.includes('manifest.json') && !added.length && !removed.length)
    lines.push({
      key: 'manifest',
      label: [{ text: 'Design settings' }],
      details: [{ text: 'changed' }],
      selectors: [],
      tokens: [],
      rules: [],
    });
  return { changes, lines };
}

const detailText = ({ text, from, to }: SummaryDetail) =>
  [text, from === undefined ? '' : `${from} →`, to ?? ''].filter(Boolean).join(' ');

/** A line as plain text, e.g. for History and for screen readers. */
export const lineText = (line: SummaryLine): string =>
  `${line.label.map((part) => part.text).join('')}: ${line.details.map(detailText).join(', ')}`;
