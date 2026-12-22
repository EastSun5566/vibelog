/**
 * The CSS rules of a design as the Studio sees them (ADR-039): which rules style a picked element,
 * which tokens they read, and which rules a change touched. The preview frame cannot read its
 * stylesheets (its origin is opaque), so the Studio parses the text it already has, with the
 * parser its CSS editor uses, and the frame only matches selectors.
 */
import { cssLanguage } from '@codemirror/lang-css';
import { PICK_LIMITS } from './protocol.js';

type SyntaxNode = ReturnType<typeof cssLanguage.parser.parse>['topNode'];

export interface CssRule {
  path: string;
  /** The selector list as written, comments removed and spaces collapsed. */
  selector: string;
  /** The at-rules around it, e.g. `@media (min-width: 40rem)`; '' at the top level. */
  context: string;
  /** Custom properties the rule reads with `var()`, in order, without repeats. */
  tokens: string[];
  /** The declarations, comments removed and spaces collapsed: what a change compares. */
  body: string;
  /** 1-based line of the selector. */
  line: number;
}

const tidy = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();

const AT_RULES = new Set([
  'MediaStatement',
  'SupportsStatement',
  'AtRule',
  'ScopeStatement',
  'KeyframesStatement',
]);

function blockOf(node: SyntaxNode): SyntaxNode | null {
  return node.getChild('Block');
}

/** The offsets of a character outside quotes and escapes; `nested` counts those in brackets too. */
function offsetsOf(text: string, wanted: string, nestedToo = false): number[] {
  const offsets: number[] = [];
  let depth = 0;
  let quote = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? '';
    if (char === '\\') index += 1;
    else if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === wanted && (nestedToo || depth === 0)) offsets.push(index);
    else if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') depth -= 1;
  }
  return offsets;
}

/** Splits CSS text at a separator that is not in quotes or brackets; empty parts are dropped. */
function splitTop(text: string, separator: string): string[] {
  let start = 0;
  return [...offsetsOf(text, separator), text.length].flatMap((offset) => {
    const part = text.slice(start, offset).trim();
    start = offset + 1;
    return part ? [part] : [];
  });
}

/** Splits a selector list at its top-level commas. */
export const selectorParts = (selector: string): string[] => splitTop(selector, ',');

/** A nested rule's selector as a plain one: `&` is its parent, a bare one is a descendant. */
function nested(parent: string, selector: string): string {
  const outer = `:is(${parent})`;
  return selectorParts(selector)
    .map((part) => {
      const parents = offsetsOf(part, '&', true);
      if (!parents.length) return `${outer} ${part}`;
      // From the end, so the earlier offsets stay right; a quoted `&` is text, not the parent.
      return parents.reduceRight(
        (text, offset) => text.slice(0, offset) + outer + text.slice(offset + 1),
        part,
      );
    })
    .join(', ');
}

/** `@keyframes`, prefixed ones included: `from` and `to` select no element. */
const keyframes = (css: string, node: SyntaxNode) =>
  node.name === 'KeyframesStatement' ||
  (node.name === 'AtRule' && /^@(?:-\w+-)?keyframes\b/iu.test(css.slice(node.from, node.to)));

const STATEMENTS = new Set(['RuleSet', ...AT_RULES]);

/**
 * Every rule of a stylesheet, at-rule blocks and nested rules included (a nested selector is
 * written out against its parent); keyframes are not rules of elements.
 */
export function cssRules(path: string, css: string): CssRule[] {
  const rules: CssRule[] = [];
  const tree = cssLanguage.parser.parse(css);
  const lineAt = (offset: number) => css.slice(0, offset).split('\n').length;
  /** A block's own declarations, without the rules and at-rules nested in it. */
  const own = (block: SyntaxNode) => {
    let text = '';
    let from = block.from + 1;
    for (let child = block.firstChild; child; child = child.nextSibling)
      if (STATEMENTS.has(child.name)) {
        text += css.slice(from, child.from);
        from = child.to;
      }
    return text + css.slice(from, Math.max(from, block.to - 1));
  };
  const add = (selector: string, contexts: readonly string[], block: SyntaxNode, at: number) => {
    const body = own(block);
    const tokens = [
      ...new Set(
        [...body.replace(/\/\*[\s\S]*?\*\//gu, '').matchAll(/var\(\s*(--[\w-]+)/gu)].flatMap(
          (match) => (match[1] ? [match[1]] : []),
        ),
      ),
    ];
    rules.push({
      path,
      selector,
      context: contexts.join(' '),
      tokens,
      body: tidy(body),
      line: lineAt(at),
    });
  };
  const walk = (node: SyntaxNode, parent: string, contexts: readonly string[]) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (keyframes(css, child)) continue;
      const block = blockOf(child);
      if (!block) continue;
      if (child.name === 'RuleSet') {
        const written = tidy(css.slice(child.from, block.from));
        if (!written) continue;
        const selector = parent ? nested(parent, written) : written;
        add(selector, contexts, block, child.from);
        walk(block, selector, contexts);
      } else if (AT_RULES.has(child.name)) {
        const inner = [...contexts, tidy(css.slice(child.from, block.from))];
        // `.card { @media (…) { padding: 0 } }`: declarations of the rule around it.
        if (parent && block.getChild('Declaration')) add(parent, inner, block, child.from);
        walk(block, parent, inner);
      }
    }
  };
  walk(tree.topNode, '', []);
  return rules;
}

/** `*`, `*::before` and the like: they match every element, so they say nothing about one. */
export const universal = (selector: string) =>
  selectorParts(selector).every((part) => /^\*(?:::?[\w-]+)*$/u.test(part));

/** Whether the frame can match a rule's selector against an element (ADR-039). */
export const matchable = (rule: CssRule) =>
  rule.selector.length <= PICK_LIMITS.selector && !universal(rule.selector);

const ROOT = /^(?:html)?:root$/u;

/** The declarations of a rule's `body`, the last one of a property winning. */
export function declarations(body: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const item of splitTop(body, ';')) {
    const colon = item.indexOf(':');
    const name = item.slice(0, Math.max(0, colon)).trim();
    const value = item.slice(colon + 1).trim();
    if (!name || !value) continue;
    const property = name.startsWith('--') ? name : name.toLowerCase();
    // Set again: it now counts from its last place.
    values.delete(property);
    values.set(property, value);
  }
  return values;
}

/** What the `:root` rule declares for the whole design: compared as tokens, not as a rule. */
export const isToken = (property: string) =>
  property.startsWith('--') || property === 'color-scheme';
const isRoot = (rule: CssRule) => ROOT.test(rule.selector) && !rule.context;
const only = (body: string, wanted: (property: string) => boolean) =>
  new Map([...declarations(body)].filter(([property]) => wanted(property)));
/** What a change of the rule itself is read from: for `:root`, what is not a token. */
const compared = (rule: CssRule) =>
  isRoot(rule)
    ? [...only(rule.body, (property) => !isToken(property))]
        .map(([property, value]) => `${property}:${value}`)
        .join(';')
    : rule.body;

/** The root tokens of a stylesheet, the last `:root` rule that declares one winning. */
export const rootTokens = (rules: Iterable<CssRule>): Map<string, string> =>
  only(
    [...rules]
      .filter(isRoot)
      .map((rule) => rule.body)
      .join(';'),
    isToken,
  );

export interface RuleChange {
  path: string;
  selector: string;
  context: string;
  change: 'added' | 'changed' | 'removed';
  /** The rule as it is now, or as it was when removed. */
  rule: CssRule;
  /** The rule as it was; null when added. */
  previous: CssRule | null;
}

export interface TokenChange {
  path: string;
  name: string;
  before: string | null;
  after: string | null;
}

export interface DesignChanges {
  rules: RuleChange[];
  /** Values of `:root` custom properties: every element that reads them follows. */
  tokens: TokenChange[];
  /** Templates and the manifest: layout, not rules. */
  files: string[];
}

const keyed = (rules: readonly CssRule[]) => {
  const map = new Map<string, CssRule>();
  for (const rule of rules) {
    const base = `${rule.context}\u0000${rule.selector}`;
    let key = base;
    for (let index = 2; map.has(key); index += 1) key = `${base}\u0000${String(index)}`;
    map.set(key, rule);
  }
  return map;
};

/** What changed between two versions of a design's files, rule by rule. */
export function designChanges(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): DesignChanges {
  const changes: DesignChanges = { rules: [], tokens: [], files: [] };
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const path of paths) {
    const old = before[path];
    const now = after[path];
    if (old === now) continue;
    if (!path.endsWith('.css')) {
      changes.files.push(path);
      continue;
    }
    const was = keyed(cssRules(path, old ?? ''));
    const is = keyed(cssRules(path, now ?? ''));
    for (const [key, rule] of is) {
      const previous = was.get(key) ?? null;
      const text = compared(rule);
      if (previous ? compared(previous) === text : isRoot(rule) && !text) continue;
      changes.rules.push({ ...pick(rule), change: previous ? 'changed' : 'added', rule, previous });
    }
    for (const [key, rule] of was)
      if (!is.has(key) && !(isRoot(rule) && !compared(rule)))
        changes.rules.push({ ...pick(rule), change: 'removed', rule, previous: rule });
    const oldTokens = rootTokens(was.values());
    const newTokens = rootTokens(is.values());
    for (const name of new Set([...oldTokens.keys(), ...newTokens.keys()])) {
      const from = oldTokens.get(name) ?? null;
      const to = newTokens.get(name) ?? null;
      if (from !== to) changes.tokens.push({ path, name, before: from, after: to });
    }
  }
  return changes;
}

const pick = (rule: CssRule) => ({
  path: rule.path,
  selector: rule.selector,
  context: rule.context,
});
