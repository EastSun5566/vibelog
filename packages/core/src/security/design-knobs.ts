import * as csstree from 'css-tree';
import type { DesignKnob } from '../design/workspace.js';
import { error, type Diagnostic } from '../shared/diagnostics.js';
import { readRootTokens } from './design-tokens.js';

/**
 * Knobs (ADR-038): sliders over numeric tokens of the first `:root` rule, declared in the
 * manifest. A knob must move a token that exists and is used, within a range that stays
 * readable, so no position of a slider makes the blog hard to read.
 */

export const KNOB_RANGE = 'manifest.knob-range';
export const KNOB_TOKEN = 'manifest.knob-token';
export const KNOB_UNUSED = 'manifest.knob-unused';
export const KNOB_FLOOR = 'manifest.knob-floor';

/** Positions a slider may have, so a step is a step a writer can see. */
const MAX_STEPS = 200;
const NUMBER = /^(-?(?:\d+\.?\d*|\.\d+))(rem|em|px|%)?$/u;
const PAGE_SELECTORS = new Set(['html', 'body', ':root']);

/**
 * The smallest `min` per unit: body text where the page's own font size reads the token, other
 * text, and line heights. A plain number in a font size is taken as a factor of 1em.
 */
export const FLOORS = {
  page: { rem: 1, em: 1, px: 16, '%': 100, '': 1 },
  text: { rem: 0.75, em: 0.75, px: 12, '%': 75, '': 0.75 },
  lineHeight: { rem: 1.2, em: 1.2, px: null, '%': 120, '': 1.2 },
} as const satisfies Record<string, Record<DesignKnob['unit'], number | null>>;
type Use = keyof typeof FLOORS;

const describe = (value: number, unit: string) => `${String(value)}${unit}`;
const reads = (value: string, token: string) =>
  new RegExp(`var\\(\\s*${token}\\s*[,)]`, 'u').test(value);

/** Where the stylesheets read each token: font sizes (on the page or not) and line heights. */
function uses(stylesheets: readonly { css: string }[], tokens: readonly string[]) {
  const found = new Map<string, { any: boolean; uses: Set<Use> }>(
    tokens.map((token) => [token, { any: false, uses: new Set<Use>() }]),
  );
  for (const { css } of stylesheets) {
    let ast: csstree.CssNode;
    try {
      ast = csstree.parse(css, { parseCustomProperty: false, parseValue: false });
    } catch {
      continue; // Syntax errors are reported by the stylesheet check.
    }
    csstree.walk(ast, {
      visit: 'Declaration',
      enter(node: csstree.Declaration) {
        const value = csstree.generate(node.value);
        const property = node.property.toLowerCase();
        const rule = this.rule;
        const page =
          rule?.prelude.type === 'SelectorList' &&
          csstree
            .generate(rule.prelude)
            .split(',')
            .some((selector) => PAGE_SELECTORS.has(selector.trim().toLowerCase()));
        for (const [token, entry] of found) {
          if (!reads(value, token)) continue;
          entry.any = true;
          if (property === 'font-size') entry.uses.add(page ? 'page' : 'text');
          else if (property === 'line-height') entry.uses.add('lineHeight');
        }
      },
    });
  }
  return found;
}

/** Diagnostics for the manifest's knobs, given the stylesheets in cascade order. */
export function checkDesignKnobs(
  knobs: readonly DesignKnob[] | undefined,
  stylesheets: readonly { path: string; css: string }[],
): Diagnostic[] {
  const [main] = stylesheets;
  if (!knobs?.length || !main) return [];
  const diagnostics: Diagnostic[] = [];
  const fail = (code: string, knob: DesignKnob, message: string) =>
    diagnostics.push(
      error(code, `Knob "${knob.label}" (${knob.token}): ${message}`, 'manifest.json'),
    );
  const tokens = readRootTokens(main.css) ?? new Map<string, string>();
  const found = uses(
    stylesheets,
    knobs.map((knob) => knob.token),
  );
  const seen = new Set<string>();

  for (const knob of knobs) {
    if (seen.has(knob.token)) {
      fail(KNOB_TOKEN, knob, 'another knob already moves this token.');
      continue;
    }
    seen.add(knob.token);
    if (
      !(knob.min < knob.max) ||
      !(knob.step > 0) ||
      (knob.max - knob.min) / knob.step > MAX_STEPS
    ) {
      fail(
        KNOB_RANGE,
        knob,
        `min must be below max and step above 0, with at most ${String(MAX_STEPS)} steps between them.`,
      );
      continue;
    }
    const declared = tokens.get(knob.token);
    const match = declared === undefined ? null : NUMBER.exec(declared);
    if (!match) {
      fail(
        KNOB_TOKEN,
        knob,
        `the first :root rule of ${main.path} must declare it with a number${knob.unit ? ` in ${knob.unit}` : ''}, such as ${describe(knob.min, knob.unit)}. Knobs move sizes, spacing and line heights, never colors or fonts.`,
      );
      continue;
    }
    const value = Number(match[1]);
    const unit = match[2] ?? '';
    if (unit !== knob.unit || value < knob.min || value > knob.max) {
      fail(
        KNOB_TOKEN,
        knob,
        `its value ${declared ?? ''} must be in ${knob.unit || 'no unit'}, between ${describe(knob.min, knob.unit)} and ${describe(knob.max, knob.unit)}.`,
      );
      continue;
    }
    const entry = found.get(knob.token);
    if (!entry?.any) {
      fail(
        KNOB_UNUSED,
        knob,
        `nothing uses var(${knob.token}), so the slider would change nothing.`,
      );
      continue;
    }
    for (const use of entry.uses) {
      const floor = FLOORS[use][knob.unit];
      if (floor === null) {
        fail(KNOB_FLOOR, knob, 'a line height knob needs a plain number, %, em or rem, not px.');
      } else if (knob.min < floor) {
        const where =
          use === 'page' ? 'the page font size' : use === 'text' ? 'a font size' : 'a line height';
        fail(
          KNOB_FLOOR,
          knob,
          `it sets ${where}, so min must be at least ${describe(floor, knob.unit)} to stay readable.`,
        );
      }
    }
  }
  return diagnostics;
}
