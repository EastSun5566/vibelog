import * as csstree from 'css-tree';
import { warning, type Diagnostic } from '../shared/diagnostics.js';
import { colorOf, contrast } from './code-blocks.js';

/**
 * The design token contract: the custom properties that the Studio's Style panel reads and writes.
 * The panel edits the first `:root` rule of the manifest's first stylesheet, so a design keeps its
 * quick style controls only while that rule declares the required tokens and the rest of the CSS
 * uses them through `var()`. A change that breaks this is refused (see `applyTransaction`); a
 * design that never followed the contract keeps working, with warnings.
 */

export interface DesignToken {
  name: string;
  required: boolean;
  /** What the token is for, for the design agent. */
  role: string;
}

export const DESIGN_TOKENS: readonly DesignToken[] = [
  { name: '--background', required: true, role: 'page background color' },
  { name: '--text', required: true, role: 'body text color' },
  { name: '--accent', required: true, role: 'links, focus rings and highlights' },
  { name: '--font-body', required: true, role: 'body font stack' },
  { name: '--surface', required: false, role: 'raised areas such as cards and quotes' },
  { name: '--muted', required: false, role: 'secondary text such as dates and captions' },
  { name: '--border', required: false, role: 'borders and rules' },
];

export const TOKEN_MISSING = 'css.token-missing';
export const TOKEN_UNUSED = 'css.token-unused';
export const TOKEN_LITERAL_COLOR = 'css.token-literal-color';
export const TOKEN_CONTRAST = 'css.token-contrast';

/** Token problems that a change must not introduce. */
export const TOKEN_REGRESSIONS: readonly string[] = [TOKEN_MISSING, TOKEN_UNUSED];

const MIN_TEXT_CONTRAST = 4.5;
/** The Style panel warns below this for the accent, so the check agrees with it. */
const MIN_ACCENT_CONTRAST = 3;

/** Properties whose value is a color, where a literal bypasses the palette. */
const COLOR_PROPERTY =
  /^(?:color|background(?:-color)?|border(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?(?:-color)?|outline(?:-color)?|text-decoration(?:-color)?|caret-color|accent-color|column-rule(?:-color)?)$/u;
const COLOR_FUNCTIONS = new Set([
  'rgb',
  'rgba',
  'hsl',
  'hsla',
  'hwb',
  'lab',
  'lch',
  'oklab',
  'oklch',
  'color',
]);
const MAX_SELECTORS_LISTED = 5;

const isRootSelector = (rule: csstree.Rule) =>
  rule.prelude.type === 'SelectorList' &&
  csstree.generate(rule.prelude).replace(/\s+/gu, '') === ':root';

/**
 * The tokens the Style panel sees: the declarations of the first `:root { … }` block in the text,
 * the last one of a property winning. It reads them exactly as the panel's `readStyle` does (the
 * same expressions, kept equal by a test in the app), so the check and the panel always agree on
 * what counts, `html:root`, selector lists and empty values included.
 */
export function readRootTokens(css: string): Map<string, string> | null {
  const block = /:root\s*\{([^{}]*)\}/u.exec(css)?.[1];
  if (block === undefined) return null;
  const values = new Map<string, string>();
  for (const match of block.matchAll(/(color-scheme|--[a-z-]+)\s*:\s*([^;]+?)\s*(?:;|$)/giu)) {
    const [, name, value] = match;
    if (name && value?.trim()) values.set(name, value.trim());
  }
  return values;
}

/** True when a value holds a color literal outside `var()` fallbacks. */
function hasLiteralColor(value: csstree.CssNode): boolean {
  let found = false;
  csstree.walk(value, {
    enter(node: csstree.CssNode) {
      if (found) return csstree.walk.skip;
      if (node.type === 'Function') {
        const name = node.name.toLowerCase();
        if (name === 'var') return csstree.walk.skip;
        if (COLOR_FUNCTIONS.has(name)) found = true;
      } else if (node.type === 'Hash') found = true;
      return undefined;
    },
  });
  return found;
}

/** Diagnostics for the design token contract, given the stylesheets in cascade order. */
export function checkDesignTokens(
  stylesheets: readonly { path: string; css: string }[],
): Diagnostic[] {
  const [main] = stylesheets;
  if (!main) return [];
  const diagnostics: Diagnostic[] = [];
  const parsed = stylesheets.flatMap(({ path, css }) => {
    try {
      return [
        { path, css, ast: csstree.parse(css, { positions: true, parseCustomProperty: false }) },
      ];
    } catch {
      return []; // Syntax errors are reported by the stylesheet check.
    }
  });

  // The tokens: the first `:root` block of the first stylesheet, as the Style panel reads them.
  const tokens = readRootTokens(main.css) ?? new Map<string, string>();

  for (const token of DESIGN_TOKENS) {
    if (!token.required || tokens.has(token.name)) continue;
    diagnostics.push(
      warning(
        TOKEN_MISSING,
        `The first :root rule of ${main.path} does not declare ${token.name} with a value (the ${token.role}), so the Style panel cannot edit it. Declare it there and use it with var(${token.name}).`,
        main.path,
      ),
    );
  }

  // A reference anywhere counts, even from another custom property.
  const referenced = new Set<string>();
  for (const { css } of parsed)
    for (const match of css.replace(/\/\*[\s\S]*?\*\//gu, '').matchAll(/var\(\s*(--[\w-]+)/gu))
      if (match[1]) referenced.add(match[1]);
  for (const token of DESIGN_TOKENS) {
    if (!token.required || !tokens.has(token.name) || referenced.has(token.name)) continue;
    diagnostics.push(
      warning(
        TOKEN_UNUSED,
        `${token.name} (the ${token.role}) is declared but nothing uses it, so changing it in the Style panel changes nothing. Use var(${token.name}) where the design sets it.`,
        main.path,
      ),
    );
  }

  for (const { path, ast } of parsed) {
    const selectors: string[] = [];
    let count = 0;
    let line: number | undefined;
    csstree.walk(ast, {
      visit: 'Rule',
      enter(rule: csstree.Rule) {
        if (isRootSelector(rule)) return;
        let literal = false;
        rule.block.children.forEach((node) => {
          if (
            node.type === 'Declaration' &&
            !node.property.startsWith('--') &&
            COLOR_PROPERTY.test(node.property.toLowerCase()) &&
            hasLiteralColor(node.value)
          ) {
            literal = true;
            count += 1;
            line ??= node.loc?.start.line;
          }
        });
        if (literal && selectors.length < MAX_SELECTORS_LISTED)
          selectors.push(csstree.generate(rule.prelude));
      },
    });
    if (count === 0) continue;
    const more = count > selectors.length ? ', …' : '';
    diagnostics.push(
      warning(
        TOKEN_LITERAL_COLOR,
        `${String(count)} declaration${count === 1 ? '' : 's'} in ${path} set colors directly (${selectors.join(', ')}${more}), so they do not follow the Style panel's palette. Prefer var(--text), var(--accent) and the other tokens.`,
        path,
        { line },
      ),
    );
  }

  const color = (name: string) => {
    const value = tokens.get(name);
    return value === undefined ? null : colorOf(value, tokens);
  };
  const background = color('--background');
  for (const [name, minimum, use] of [
    ['--text', MIN_TEXT_CONTRAST, 'text'],
    ['--accent', MIN_ACCENT_CONTRAST, 'links'],
  ] as const) {
    const foreground = color(name);
    if (!background || !foreground) continue;
    const ratio = contrast(foreground, background);
    if (ratio >= minimum) continue;
    diagnostics.push(
      warning(
        TOKEN_CONTRAST,
        `${name} on --background has a contrast of ${ratio.toFixed(1)}:1, below ${String(minimum)}:1, so ${use} are hard to read.`,
        main.path,
      ),
    );
  }
  return diagnostics;
}
