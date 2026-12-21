import * as csstree from 'css-tree';
import { colorOf, contrast, type Rgb } from './code-blocks.js';
import { FLOORS } from './design-knobs.js';
import { readRootTokens } from './design-tokens.js';

/**
 * Readability checks (ADR-040): what can be read from a design's CSS without a browser. Token
 * contrast, literal font sizes and line heights, the column's line length and, for a CJK blog,
 * whether the body font stack names a CJK font. A change by VibeLog's AI may not add an issue;
 * a writer's own edits only see them in the Style panel.
 */

export const READABILITY_CONTRAST = 'readability.contrast';
export const READABILITY_FONT_SIZE = 'readability.font-size';
export const READABILITY_LINE_HEIGHT = 'readability.line-height';
export const READABILITY_LINE_LENGTH = 'readability.line-length';
export const READABILITY_CJK_FONT = 'readability.cjk-font';

export interface ReadabilityIssue {
  code: string;
  /** For the design agent, in English. */
  message: string;
  path: string;
  line?: number;
  /** What was measured, e.g. `3.1:1`, `0.7rem`, `1.3` or `62` (characters). */
  value: string;
  /** What it needs, e.g. `4.5:1`, `1rem` or `20–50`. */
  target: string;
  /** The measured number (a ratio, a size in the value's unit, a factor or characters). */
  measured?: number;
  /** The bounds `measured` must stay within, for fixes. */
  min?: number;
  max?: number;
  /** The token measured (`--muted`, `--content-width`, `--font-body`). */
  token?: string;
  /** For contrast: the background token. */
  against?: string;
  /** For font sizes and line heights: the rule's selector. */
  selector?: string;
  /**
   * A token value that resolves the issue, for the Studio's one-click fix: the nearest color
   * that reads on every background, the widest column within range, or the stack with CJK
   * families. Absent where a fix needs judgment (sizes and line heights in rules).
   */
  fix?: { token: string; value: string };
}

/**
 * A design's readability issues, and the keys (`readabilityKey`) of every check that could be
 * measured, passing or not: an issue that is gone is fixed only if its check is still measured.
 */
export interface ReadabilityReport {
  issues: ReadabilityIssue[];
  checked: string[];
}

/** Text and secondary text need 4.5:1 (WCAG 1.4.3); links 3:1, as the Style panel warns. */
export const CONTRAST_PAIRS: readonly {
  token: string;
  minimum: number;
  use: string;
}[] = [
  { token: '--text', minimum: 4.5, use: 'body text' },
  { token: '--muted', minimum: 4.5, use: 'secondary text' },
  { token: '--accent', minimum: 3, use: 'links' },
];
export const CONTRAST_BACKGROUNDS: readonly string[] = ['--background', '--surface'];

/** Line spacing for body text: WCAG 1.4.8 asks for 1.5; CJK glyphs fill the em, so a bit more. */
export const LINE_HEIGHT = { latin: 1.5, cjk: 1.6 } as const;
/**
 * Characters per line of the column, estimated from `--content-width` and the body font size:
 * a CJK character is about 1em wide, an average Latin one about 0.5em. WCAG 1.4.8 asks for at
 * most 80 (40 CJK); the bounds are looser because the estimate is rough.
 */
export const LINE_LENGTH = {
  cjk: { perEm: 1, min: 20, max: 50 },
  latin: { perEm: 2, min: 40, max: 100 },
} as const;

/** Font families that cover Chinese, Japanese or Korean, as they appear in font stacks. */
const CJK_FAMILY =
  /noto (?:sans|serif)(?: mono)? cjk|noto (?:sans|serif) (?:tc|sc|hk|jp|kr)\b|source han|pingfang|hiragino|heiti|songti|kaiti|yuanti|microsoft (?:jhenghei|yahei)|myungjo|myeongjo|batang|gulim|dotum|ms (?:p?gothic|p?mincho)|meiryo|yu (?:gothic|mincho)|apple sd gothic|malgun|nanum|simsun|simhei|mingliu|lxgw|wenquanyi|droid sans fallback|biz ud|sarasa/iu;

const BODY_SELECTORS = new Set(['html', 'body', ':root', '.vibe-post-content']);
const NUMBER = /^(-?(?:\d+\.?\d*|\.\d+))(rem|em|px|%|ch)?$/u;
/** Absolute keywords below the text floor (CSS Fonts: x-small is 10px, xx-small 9px). */
const SMALL_KEYWORDS: Readonly<Record<string, number>> = { 'xx-small': 0.5625, 'x-small': 0.625 };

/** True for languages written in CJK scripts: Chinese, Japanese, Korean. */
export const isCjk = (language: string) => /^(?:zh|ja|ko)(?:-|$)/iu.test(language.trim());

type Unit = 'rem' | 'em' | 'px' | '%' | '';

/** A literal length's number and unit, or null for anything computed (`var()`, `calc()`). */
function length(value: string): { value: number; unit: Unit | 'ch' } | null {
  const match = NUMBER.exec(value.trim().toLowerCase());
  if (!match) return null;
  return { value: Number(match[1]), unit: (match[2] ?? '') as Unit | 'ch' };
}

/** In rem, taking em and % as relative to 1rem (the page) as the knob floors do. */
function inRem(value: number, unit: Unit | 'ch'): number | null {
  switch (unit) {
    case 'px':
      return value / 16;
    case '%':
      return value / 100;
    case 'rem':
    case 'em':
      return value;
    default:
      return null;
  }
}

/** The literal font size of a value: a length, `clamp()`'s minimum, or a small keyword. */
function fontSizeOf(node: csstree.Value): { value: number; unit: Unit; text: string } | null {
  const [first, ...rest] = node.children.toArray();
  if (!first || rest.length) return null;
  if (first.type === 'Identifier') {
    const rem = SMALL_KEYWORDS[first.name.toLowerCase()];
    return rem === undefined ? null : { value: rem, unit: 'rem', text: first.name };
  }
  // clamp(): the smallest the text gets.
  const literal =
    first.type === 'Function' && first.name.toLowerCase() === 'clamp'
      ? first.children.first
      : first;
  if (literal?.type !== 'Dimension' && literal?.type !== 'Percentage') return null;
  const text = csstree.generate(literal);
  const found = length(text);
  if (!found || found.unit === 'ch' || found.unit === '') return null;
  return { value: found.value, unit: found.unit, text: csstree.generate(first) };
}

/** A line height as a factor of the font size, or null when it depends on more than the value. */
function lineHeightOf(node: csstree.Value): { factor: number; text: string } | null {
  const text = csstree.generate(node).trim();
  if (text.toLowerCase() === 'normal') return { factor: 1.2, text };
  const found = length(text);
  if (!found) return null;
  if (found.unit === '') return { factor: found.value, text };
  if (found.unit === '%') return { factor: found.value / 100, text };
  if (found.unit === 'em') return { factor: found.value, text };
  return null;
}

const selectorsOf = (rule: csstree.Rule | null) =>
  rule?.prelude.type === 'SelectorList'
    ? csstree
        .generate(rule.prelude)
        .split(',')
        .map((selector) => selector.trim().toLowerCase())
    : [];

const toHex = (rgb: Rgb) =>
  `#${rgb
    .map((channel) =>
      Math.round(Math.min(255, Math.max(0, channel)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;

function toHsl([r, g, b]: Rgb): [number, number, number] {
  const [red, green, blue] = [r / 255, g / 255, b / 255];
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const lightness = (max + min) / 2;
  if (max === min) return [0, 0, lightness];
  const delta = max - min;
  const saturation = delta / (1 - Math.abs(2 * lightness - 1));
  const hue =
    max === red
      ? ((green - blue) / delta + 6) % 6
      : max === green
        ? (blue - red) / delta + 2
        : (red - green) / delta + 4;
  return [hue * 60, saturation, lightness];
}

function fromHsl([hue, saturation, lightness]: [number, number, number]): Rgb {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const x = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lightness - chroma / 2;
  const [r, g, b] =
    hue < 60
      ? [chroma, x, 0]
      : hue < 120
        ? [x, chroma, 0]
        : hue < 180
          ? [0, chroma, x]
          : hue < 240
            ? [0, x, chroma]
            : hue < 300
              ? [x, 0, chroma]
              : [chroma, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

/**
 * The color nearest to `color`, keeping its hue and saturation, that reaches `minimum` on every
 * background: its lightness moves in small steps, darker or lighter, whichever gets there first.
 */
export function readableColor(
  color: Rgb,
  backgrounds: readonly Rgb[],
  minimum: number,
): string | null {
  const [hue, saturation, lightness] = toHsl(color);
  const passes = (candidate: string) => {
    const rgb = colorOf(candidate, new Map());
    return rgb !== null && backgrounds.every((background) => contrast(rgb, background) >= minimum);
  };
  for (let step = 1; step <= 200; step += 1)
    for (const direction of [-1, 1]) {
      const next = lightness + (direction * step) / 200;
      if (next < 0 || next > 1) continue;
      const candidate = toHex(fromHsl([hue, saturation, next]));
      if (passes(candidate)) return candidate;
    }
  return null;
}

/** Families to add for a CJK language, by the stack's generic family. */
function cjkFamilies(language: string, serif: boolean): string[] {
  const tag = language.trim().toLowerCase();
  const script = tag.startsWith('ja')
    ? 'jp'
    : tag.startsWith('ko')
      ? 'kr'
      : /^zh-(?:tw|hk|mo|hant)/u.test(tag)
        ? 'tc'
        : 'sc';
  const families = {
    tc: [
      ['"Noto Sans TC"', '"PingFang TC"', '"Microsoft JhengHei"'],
      ['"Noto Serif TC"', '"Songti TC"'],
    ],
    sc: [
      ['"Noto Sans SC"', '"PingFang SC"', '"Microsoft YaHei"'],
      ['"Noto Serif SC"', '"Songti SC"'],
    ],
    jp: [
      ['"Noto Sans JP"', '"Hiragino Sans"', '"Yu Gothic"'],
      ['"Noto Serif JP"', '"Hiragino Mincho ProN"', '"Yu Mincho"'],
    ],
    kr: [
      ['"Noto Sans KR"', '"Apple SD Gothic Neo"', '"Malgun Gothic"'],
      ['"Noto Serif KR"', '"AppleMyungjo"'],
    ],
  } as const;
  return [...families[script][serif ? 1 : 0]];
}

const GENERIC_FAMILY =
  /^(?:serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-(?:serif|sans-serif|monospace|rounded)|math|emoji)$/u;

/** The stack with CJK families for `language` before its trailing generic families. */
export function withCjkFamilies(stack: string, language: string): string {
  const parts = stack
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  let at = parts.length;
  while (at > 0 && GENERIC_FAMILY.test((parts[at - 1] ?? '').toLowerCase())) at -= 1;
  const serif = parts.slice(at).some((part) => part.toLowerCase() === 'serif');
  return [...parts.slice(0, at), ...cjkFamilies(language, serif), ...parts.slice(at)].join(', ');
}

/** The families of a font stack, unquoted and lower case. */
export const fontFamilies = (stack: string) =>
  stack
    .split(',')
    .map((family) =>
      family
        .trim()
        .replace(/^["']|["']$/gu, '')
        .toLowerCase(),
    )
    .filter(Boolean);

export const hasCjkFamily = (stack: string) =>
  fontFamilies(stack).some((family) => CJK_FAMILY.test(family));

/**
 * The readability issues of a design, given its stylesheets in cascade order and the blog's
 * language (`site.language`). Pure and synchronous; it parses untrusted CSS, so production code
 * runs it in a render process (`Renderer.readability`).
 */
export function readabilityReport(
  stylesheets: readonly { path: string; css: string }[],
  language: string,
): ReadabilityReport {
  const [main] = stylesheets;
  if (!main) return { issues: [], checked: [] };
  const cjk = isCjk(language);
  const issues: ReadabilityIssue[] = [];
  const checked = new Set<string>();
  const mark = (code: string, path: string, place: Partial<ReadabilityIssue> = {}) =>
    checked.add(readabilityKey({ code, path, ...place }));
  const tokens = readRootTokens(main.css) ?? new Map<string, string>();
  const resolve = (name: string) => {
    let value = tokens.get(name);
    for (let depth = 0; value !== undefined && depth < 8; depth += 1) {
      const reference = /^var\(\s*(--[\w-]+)\s*\)$/u.exec(value)?.[1];
      if (!reference) break;
      value = tokens.get(reference);
    }
    return value;
  };

  // Contrast of the palette tokens. Translucent or computed colors cannot be decided: skipped.
  const backgrounds = CONTRAST_BACKGROUNDS.flatMap((name) => {
    const value = tokens.get(name);
    const color = value === undefined ? null : colorOf(value, tokens);
    return color ? [color] : [];
  });
  const fixes = new Map<string, string | null>();
  const fixOf = (token: string, foreground: Rgb, minimum: number) => {
    if (!fixes.has(token)) fixes.set(token, readableColor(foreground, backgrounds, minimum));
    const value = fixes.get(token);
    return value ? { fix: { token, value } } : {};
  };
  for (const against of CONTRAST_BACKGROUNDS) {
    const backgroundValue = tokens.get(against);
    const background = backgroundValue === undefined ? null : colorOf(backgroundValue, tokens);
    if (!background) continue;
    for (const { token, minimum, use } of CONTRAST_PAIRS) {
      const value = tokens.get(token);
      const foreground = value === undefined ? null : colorOf(value, tokens);
      if (!foreground) continue;
      const ratio = contrast(foreground, background);
      mark(READABILITY_CONTRAST, main.path, { token, against });
      if (ratio >= minimum) continue;
      issues.push({
        code: READABILITY_CONTRAST,
        message: `${token} on ${against} has a contrast of ${ratio.toFixed(1)}:1, below ${String(minimum)}:1, so ${use} is hard to read. Change the ${token} value in the first :root rule of ${main.path}.`,
        path: main.path,
        value: `${ratio.toFixed(1)}:1`,
        target: `${String(minimum)}:1`,
        measured: ratio,
        min: minimum,
        token,
        against,
        ...fixOf(token, foreground, minimum),
      });
    }
  }

  // Font sizes and line heights written as literal values; tokens are the knobs' business.
  let bodyRem = 1;
  for (const { path, css } of stylesheets) {
    let ast: csstree.CssNode;
    try {
      ast = csstree.parse(css, { positions: true, parseCustomProperty: false });
    } catch {
      continue; // Syntax errors are reported by the stylesheet check.
    }
    csstree.walk(ast, {
      visit: 'Declaration',
      enter(node: csstree.Declaration) {
        if (node.value.type !== 'Value') return;
        const property = node.property.toLowerCase();
        if (property !== 'font-size' && property !== 'line-height') return;
        const selectors = selectorsOf(this.rule);
        if (!selectors.length) return;
        const body = selectors.some((selector) => BODY_SELECTORS.has(selector));
        const selector = csstree.generate(this.rule?.prelude ?? node);
        const line = node.loc?.start.line;
        if (property === 'font-size') {
          const size = fontSizeOf(node.value);
          if (!size) return;
          const use = body ? 'page' : 'text';
          const floor = FLOORS[use][size.unit];
          if (path === main.path && selectors.includes('body'))
            bodyRem = inRem(size.value, size.unit) ?? bodyRem;
          mark(READABILITY_FONT_SIZE, path, { selector });
          if (size.value >= floor) return;
          issues.push({
            code: READABILITY_FONT_SIZE,
            message: `font-size ${size.text} on ${selector} is below ${String(floor)}${size.unit}, too small to read${body ? ' for body text' : ''}. Use at least ${String(floor)}${size.unit}.`,
            path,
            line,
            value: size.text,
            target: `${String(floor)}${size.unit}`,
            measured: size.value,
            min: floor,
            selector,
          });
          return;
        }
        if (!body) return;
        const height = lineHeightOf(node.value);
        const minimum = cjk ? LINE_HEIGHT.cjk : LINE_HEIGHT.latin;
        if (!height) return;
        mark(READABILITY_LINE_HEIGHT, path, { selector });
        if (height.factor >= minimum) return;
        issues.push({
          code: READABILITY_LINE_HEIGHT,
          message: `line-height ${height.text} on ${selector} is below ${String(minimum)}, so lines of body text run together${cjk ? ' (CJK text needs a little more)' : ''}. Use at least ${String(minimum)}.`,
          path,
          line,
          value: height.text,
          target: String(minimum),
          measured: height.factor,
          min: minimum,
          selector,
        });
      },
    });
  }

  // Line length: the column width over the body font size, in characters.
  const width = resolve('--content-width');
  const measured = width === undefined ? null : length(width);
  // A percentage is a share of the container, which only a browser knows: not measured.
  if (measured && measured.unit !== '%' && width !== undefined) {
    const ems =
      measured.unit === 'ch'
        ? measured.value / 2
        : measured.unit === 'em'
          ? measured.value
          : (inRem(measured.value, measured.unit) ?? Number.NaN) / bodyRem;
    const bounds = cjk ? LINE_LENGTH.cjk : LINE_LENGTH.latin;
    const characters = Math.round(ems * bounds.perEm);
    const long = characters > bounds.max;
    // The widest (or narrowest) column within range, in steps of half a rem.
    const rem = ((long ? bounds.max : bounds.min) / bounds.perEm) * bodyRem;
    const fixed = (long ? Math.floor(rem * 2) : Math.ceil(rem * 2)) / 2;
    if (Number.isFinite(characters))
      mark(READABILITY_LINE_LENGTH, main.path, { token: '--content-width' });
    if (Number.isFinite(characters) && (long || characters < bounds.min))
      issues.push({
        code: READABILITY_LINE_LENGTH,
        message: `--content-width ${width} gives lines of about ${String(characters)} characters at the body font size, ${long ? 'too long' : 'too short'} to read comfortably (aim for ${String(bounds.min)}–${String(bounds.max)}${cjk ? ' CJK characters' : ''}). Change --content-width in the first :root rule of ${main.path}.`,
        path: main.path,
        value: String(characters),
        target: `${String(bounds.min)}–${String(bounds.max)}`,
        measured: characters,
        min: bounds.min,
        max: bounds.max,
        token: '--content-width',
        fix: { token: '--content-width', value: `${String(fixed)}rem` },
      });
  }

  // A CJK blog needs a CJK font in the stack, or each reader's system picks one.
  const stack = resolve('--font-body');
  if (cjk && stack !== undefined) mark(READABILITY_CJK_FONT, main.path, { token: '--font-body' });
  if (cjk && stack !== undefined && !hasCjkFamily(stack))
    issues.push({
      code: READABILITY_CJK_FONT,
      message: `--font-body (${stack}) names no Chinese, Japanese or Korean font, so the blog's ${language} text falls back to whatever each system picks. Add CJK families before the generic family: ${withCjkFamilies(stack, language)}.`,
      path: main.path,
      value: stack,
      target: 'a CJK font',
      token: '--font-body',
      fix: { token: '--font-body', value: withCjkFamilies(stack, language) },
    });

  return { issues, checked: [...checked] };
}

/** The readability issues of a design: `readabilityReport` without what passed. */
export const readability = (
  stylesheets: readonly { path: string; css: string }[],
  language: string,
): ReadabilityIssue[] => readabilityReport(stylesheets, language).issues;

/** What names one check, whatever its value: code, place and tokens. */
export const readabilityKey = (
  issue: Pick<ReadabilityIssue, 'code' | 'path' | 'selector' | 'token' | 'against'>,
) =>
  [issue.code, issue.path, issue.selector ?? '', issue.token ?? '', issue.against ?? ''].join('\n');

/** Issues in `after` that `before` did not have: what a change added. */
export function newReadabilityIssues(
  before: readonly ReadabilityIssue[],
  after: readonly ReadabilityIssue[],
): ReadabilityIssue[] {
  const known = new Set(before.map(readabilityKey));
  return after.filter((issue) => !known.has(readabilityKey(issue)));
}
