import * as csstree from 'css-tree';
import { warning, type Diagnostic } from '../shared/diagnostics.js';

/**
 * Finds code block backgrounds that the syntax colors cannot be read on. Platform CSS colors code
 * with the light or the dark syntax theme by the block's `color-scheme`, so a design that only
 * darkens a code block's background leaves dark syntax colors on it. A static approximation: it
 * judges only backgrounds it can resolve to one opaque color (a literal, or a `var()` defined on
 * `:root`), and stays silent when the design colors the syntax tokens itself.
 */

export const CODE_BLOCK_CONTRAST = 'css.code-block-contrast';

/** Text colors of the platform's syntax themes (`markdownShikiConfig`). */
const THEME_TEXT = { light: [0x0e, 0x11, 0x16], dark: [0xf0, 0xf3, 0xf6] } as const;
const MIN_CONTRAST = 4.5;

type Scheme = 'light' | 'dark';
export type Rgb = readonly [number, number, number];

const NAMED: Record<string, Rgb> = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  navy: [0, 0, 128],
  midnightblue: [25, 25, 112],
  darkslategray: [47, 79, 79],
  darkslategrey: [47, 79, 79],
  dimgray: [105, 105, 105],
  dimgrey: [105, 105, 105],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  silver: [192, 192, 192],
  whitesmoke: [245, 245, 245],
  ivory: [255, 255, 240],
  linen: [250, 240, 230],
  beige: [245, 245, 220],
  oldlace: [253, 245, 230],
  floralwhite: [255, 250, 240],
  snow: [255, 250, 250],
};

function hex(value: string): Rgb | null {
  const digits = value.length <= 4 ? value.replace(/./gu, (digit) => digit + digit) : value;
  if (!/^[0-9a-f]{6}(?:[0-9a-f]{2})?$/iu.test(digits)) return null;
  // A translucent background shows what is under it: undecidable here.
  if (digits.length === 8 && digits.slice(6).toLowerCase() !== 'ff') return null;
  return [0, 2, 4].map((at) => Number.parseInt(digits.slice(at, at + 2), 16)) as unknown as Rgb;
}

/** The numbers of an `rgb()` or `hsl()`, or null when one is not a plain number or percentage. */
function numbers(node: csstree.FunctionNode): number[] | null {
  const values: number[] = [];
  let slash = false;
  for (const child of node.children) {
    if (child.type === 'Operator') {
      if (child.value === '/') slash = true;
      continue;
    }
    if (child.type !== 'Number' && child.type !== 'Percentage' && child.type !== 'Dimension')
      return null;
    const number = Number(child.value);
    if (!Number.isFinite(number)) return null;
    values.push(child.type === 'Percentage' ? -number : number);
  }
  // A fourth value (or one after a slash) is alpha: anything but opaque is undecidable.
  if (values.length === 4) {
    const alpha = values[3] ?? 1;
    if (alpha < 0 ? alpha !== -100 : alpha !== 1) return null;
    values.pop();
  } else if (slash) return null;
  return values.length === 3 ? values : null;
}

function rgbFunction(values: number[]): Rgb {
  // Percentages were stored negative to tell them apart.
  return values.map((value) => (value < 0 ? (-value * 255) / 100 : value)) as unknown as Rgb;
}

function hslFunction([hue = 0, saturation = 0, lightness = 0]: number[]): Rgb {
  const s = Math.abs(saturation) / 100;
  const l = Math.abs(lightness) / 100;
  const turn = ((hue % 360) + 360) % 360;
  const k = (n: number) => (n + turn / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  return [0, 8, 4].map(
    (n) => 255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))),
  ) as unknown as Rgb;
}

function luminance([r, g, b]: Rgb): number {
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.040_45 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** The WCAG contrast ratio of two opaque colors. */
export function contrast(left: Rgb, right: Rgb): number {
  const [light, dark] = [luminance(left), luminance(right)].sort((a, b) => b - a);
  return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
}

/** Custom properties set on `:root` or `html` outside at-rules, the last one winning. */
export type Variables = Map<string, string>;

/** The one color of a value, or null when there is none or it cannot be decided. */
export function colorOf(value: string, variables: Variables, depth = 0): Rgb | null {
  if (depth > 8) return null;
  let ast: csstree.CssNode;
  try {
    ast = csstree.parse(value, { context: 'value' });
  } catch {
    return null;
  }
  if (ast.type !== 'Value') return null;
  const found: (Rgb | null)[] = [];
  for (const node of ast.children) {
    if (node.type === 'Hash') found.push(hex(node.value));
    else if (node.type === 'Identifier') {
      const name = node.name.toLowerCase();
      if (name in NAMED) found.push(NAMED[name] ?? null);
      else if (name === 'transparent' || name === 'currentcolor' || name === 'inherit')
        found.push(null);
    } else if (node.type === 'Function') {
      const name = node.name.toLowerCase();
      if (name === 'rgb' || name === 'rgba') {
        const values = numbers(node);
        found.push(values ? rgbFunction(values) : null);
      } else if (name === 'hsl' || name === 'hsla') {
        const values = numbers(node);
        found.push(values ? hslFunction(values.map(Math.abs)) : null);
      } else if (name === 'var') {
        const first = node.children.first;
        if (first?.type !== 'Identifier') return null;
        const text = csstree.generate(node);
        const comma = text.indexOf(',');
        const resolved =
          variables.get(first.name) ?? (comma < 0 ? undefined : text.slice(comma + 1, -1));
        found.push(resolved === undefined ? null : colorOf(resolved, variables, depth + 1));
      } else return null; // Gradients, images and other functions: undecidable.
    }
  }
  return found.length === 1 ? (found[0] ?? null) : null;
}

/** The compounds of a selector after its last combinator, and before it. */
function split(selector: csstree.Selector): { last: csstree.CssNode[]; before: csstree.CssNode[] } {
  const nodes = selector.children.toArray();
  let at = -1;
  nodes.forEach((node, index) => {
    if (node.type === 'Combinator') at = index;
  });
  return { last: nodes.slice(at + 1), before: nodes.slice(0, Math.max(at, 0)) };
}

const isCodeBlock = (node: csstree.CssNode) =>
  (node.type === 'TypeSelector' && node.name.toLowerCase() === 'pre') ||
  (node.type === 'ClassSelector' && node.name === 'vibe-code');

/** A code block, or the `<code>` that fills it. Pseudo-elements are not the block. */
function targetsCodeBlock(selector: csstree.Selector): boolean {
  const { last, before } = split(selector);
  if (last.some((node) => node.type === 'PseudoElementSelector')) return false;
  if (last.some(isCodeBlock)) return true;
  return (
    last.some((node) => node.type === 'TypeSelector' && node.name.toLowerCase() === 'code') &&
    before.some(isCodeBlock)
  );
}

/** Syntax tokens: anything inside a code block, e.g. `.vibe-code span`. */
function targetsTokens(selector: csstree.Selector): boolean {
  const { last, before } = split(selector);
  return (
    before.some(isCodeBlock) &&
    last.some(
      (node) =>
        node.type === 'TypeSelector' && (node.name === '*' || node.name.toLowerCase() === 'span'),
    )
  );
}

function isRoot(selector: csstree.Selector): boolean {
  const [only, ...rest] = selector.children.toArray();
  if (rest.length || !only) return false;
  return (
    (only.type === 'PseudoClassSelector' && only.name.toLowerCase() === 'root') ||
    (only.type === 'TypeSelector' && only.name.toLowerCase() === 'html')
  );
}

function darkContext(atrule: csstree.Atrule | null | undefined, selector: string): boolean {
  const prelude = atrule?.prelude ? csstree.generate(atrule.prelude).toLowerCase() : '';
  return (
    /prefers-color-scheme:\s*dark/u.test(prelude) ||
    /data-theme=["']?dark/u.test(selector.toLowerCase())
  );
}

function onlyForPrint(atrule: csstree.Atrule | null | undefined): boolean {
  if (!atrule || atrule.name.toLowerCase() !== 'media' || !atrule.prelude) return false;
  const prelude = csstree.generate(atrule.prelude).toLowerCase();
  return /\bprint\b/u.test(prelude) && !/\b(?:screen|all)\b/u.test(prelude);
}

function schemeOf(value: string): Scheme | null {
  const words = new Set(value.toLowerCase().split(/\s+/u));
  if (words.has('dark') && !words.has('light')) return 'dark';
  if (words.has('light') && !words.has('dark')) return 'light';
  return null;
}

interface Background {
  path: string;
  selector: string;
  value: string;
  dark: boolean;
  line?: number;
  column?: number;
  /** Custom properties set in the same rule. */
  local: Variables;
  /** The rule's at-rule and selector, to find a `color-scheme` set for the same blocks. */
  scope: string;
  /** A `color-scheme` set in the same rule. */
  pin: Scheme | null;
}

/** A selector that matches every code block: `pre`, `.vibe-code`, `pre.vibe-code`. */
function everyCodeBlock(selector: csstree.Selector): boolean {
  const nodes = selector.children.toArray();
  return (
    nodes.length > 0 &&
    nodes.some(isCodeBlock) &&
    nodes.every((node) => node.type === 'TypeSelector' || node.type === 'ClassSelector')
  );
}

/** Diagnostics for the design's stylesheets, given in cascade order. */
export function checkCodeBlockContrast(
  stylesheets: readonly { path: string; css: string }[],
): Diagnostic[] {
  const variables: Variables = new Map();
  const backgrounds: Background[] = [];
  // A color-scheme for every code block, and those for the blocks of one selector.
  let pinned: Scheme | null = null;
  const pins = new Map<string, Scheme>();
  let tokensStyled = false;
  for (const { path, css } of stylesheets) {
    let ast: csstree.CssNode;
    try {
      ast = csstree.parse(css, { positions: true, parseValue: false, parseCustomProperty: false });
    } catch {
      continue;
    }
    csstree.walk(ast, {
      visit: 'Rule',
      enter(rule: csstree.Rule) {
        if (onlyForPrint(this.atrule) || rule.prelude.type !== 'SelectorList') return;
        const selectors = rule.prelude.children
          .toArray()
          .filter((node): node is csstree.Selector => node.type === 'Selector');
        const declarations = rule.block.children
          .toArray()
          .filter((node): node is csstree.Declaration => node.type === 'Declaration');
        const valueOf = (node: csstree.Declaration) => csstree.generate(node.value).trim();
        const local: Variables = new Map();
        for (const node of declarations)
          if (node.property.startsWith('--')) local.set(node.property, valueOf(node));
        if (!this.atrule && selectors.some(isRoot))
          for (const [name, value] of local) variables.set(name, value);
        if (
          selectors.some(targetsTokens) &&
          declarations.some((node) => node.property.toLowerCase() === 'color')
        )
          tokensStyled = true;
        const blocks = selectors.filter(targetsCodeBlock);
        if (!blocks.length) return;
        const at = this.atrule?.prelude
          ? `@${this.atrule.name} ${csstree.generate(this.atrule.prelude)}`
          : '';
        const schemes = declarations
          .filter((node) => node.property.toLowerCase() === 'color-scheme')
          .map((node) => schemeOf(valueOf(node)));
        const pin = schemes.length ? (schemes.at(-1) ?? null) : undefined;
        if (pin !== undefined)
          for (const selector of blocks) {
            const scope = `${at}\n${csstree.generate(selector)}`;
            if (pin) pins.set(scope, pin);
            else pins.delete(scope);
            if (!at && everyCodeBlock(selector)) pinned = pin;
          }
        for (const node of declarations) {
          const property = node.property.toLowerCase();
          if (property !== 'background' && property !== 'background-color') continue;
          for (const selector of blocks) {
            const text = csstree.generate(selector);
            backgrounds.push({
              scope: `${at}\n${text}`,
              pin: pin ?? null,
              path,
              selector: text,
              value: valueOf(node),
              dark: darkContext(this.atrule, text),
              line: node.loc?.start.line,
              column: node.loc?.start.column,
              local,
            });
          }
        }
      },
    });
  }
  if (tokensStyled) return [];
  const diagnostics: Diagnostic[] = [];
  for (const background of backgrounds) {
    const color = colorOf(background.value, new Map([...variables, ...background.local]));
    if (!color) continue;
    const scheme: Scheme =
      background.pin ??
      pins.get(background.scope) ??
      pinned ??
      (background.dark ? 'dark' : 'light');
    const ratio = contrast(color, THEME_TEXT[scheme]);
    if (ratio >= MIN_CONTRAST) continue;
    const other: Scheme = scheme === 'light' ? 'dark' : 'light';
    diagnostics.push(
      warning(
        CODE_BLOCK_CONTRAST,
        `${background.selector} gives code blocks the background ${background.value}, on which the ${scheme} syntax colors cannot be read (contrast ${ratio.toFixed(1)}:1). Add color-scheme: ${other} to the same rule so the syntax colors switch with it, or use a ${scheme === 'light' ? 'lighter' : 'darker'} background.`,
        background.path,
        { line: background.line, column: background.column },
      ),
    );
  }
  return diagnostics;
}
