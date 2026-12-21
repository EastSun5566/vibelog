/**
 * The CSS rules of a design as the Studio sees them (ADR-039): which rules style a picked element,
 * which tokens they read, and which rules a change touched. The preview frame cannot read its
 * stylesheets (its origin is opaque), so the Studio parses the text it already has, with the
 * parser its CSS editor uses, and the frame only matches selectors.
 */
import { cssLanguage } from '@codemirror/lang-css';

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

/** Every rule of a stylesheet, at-rule blocks included; keyframes are not rules of elements. */
export function cssRules(path: string, css: string): CssRule[] {
  const rules: CssRule[] = [];
  const tree = cssLanguage.parser.parse(css);
  const lineAt = (offset: number) => css.slice(0, offset).split('\n').length;
  tree.iterate({
    enter(ref) {
      if (ref.name === 'KeyframesStatement') return false;
      if (ref.name !== 'RuleSet') return undefined;
      const node = ref.node;
      const block = blockOf(node);
      if (!block) return false;
      const contexts: string[] = [];
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (!AT_RULES.has(parent.name)) continue;
        const inner = blockOf(parent);
        contexts.unshift(tidy(css.slice(parent.from, inner ? inner.from : parent.to)));
      }
      const body = css.slice(block.from + 1, block.to - 1);
      const tokens = [
        ...new Set(
          [...body.replace(/\/\*[\s\S]*?\*\//gu, '').matchAll(/var\(\s*(--[\w-]+)/gu)].flatMap(
            (match) => (match[1] ? [match[1]] : []),
          ),
        ),
      ];
      const selector = tidy(css.slice(node.from, block.from));
      if (selector)
        rules.push({
          path,
          selector,
          context: contexts.join(' '),
          tokens,
          body: tidy(body),
          line: lineAt(node.from),
        });
      return false;
    },
  });
  return rules;
}

const ROOT = /^(?:html)?:root$/u;

/** The custom properties a rule declares, the last one of a name winning. */
function declared(body: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const match of body.matchAll(/(--[\w-]+|color-scheme)\s*:\s*([^;]+?)\s*(?:;|$)/gu))
    if (match[1] && match[2]) values.set(match[1], match[2]);
  return values;
}

export interface RuleChange {
  path: string;
  selector: string;
  context: string;
  change: 'added' | 'changed' | 'removed';
  /** The rule as it is now, or as it was when removed. */
  rule: CssRule;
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
      if (ROOT.test(rule.selector) && !rule.context) continue;
      const previous = was.get(key);
      if (!previous) changes.rules.push({ ...pick(rule), change: 'added', rule });
      else if (previous.body !== rule.body)
        changes.rules.push({ ...pick(rule), change: 'changed', rule });
    }
    for (const [key, rule] of was)
      if (!is.has(key) && !(ROOT.test(rule.selector) && !rule.context))
        changes.rules.push({ ...pick(rule), change: 'removed', rule });
    const rootOf = (rules: Map<string, CssRule>) =>
      declared(
        [...rules.values()]
          .filter((rule) => ROOT.test(rule.selector) && !rule.context)
          .map((rule) => rule.body)
          .join(';'),
      );
    const oldTokens = rootOf(was);
    const newTokens = rootOf(is);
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
