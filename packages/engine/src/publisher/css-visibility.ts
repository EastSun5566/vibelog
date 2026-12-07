import * as csstree from 'css-tree';

/** One element of a path from `<html>` down to an element that must stay visible. */
export interface ElementInfo {
  tag: string;
  id: string | null;
  classes: readonly string[];
}

export interface HidingRule {
  selector: string;
  declaration: string;
  line?: number;
  column?: number;
}

interface Simple {
  kind: 'type' | 'class' | 'id';
  name: string;
}
interface Compound {
  simples: Simple[];
  /** The combinator between the previous compound and this one. */
  combinator: ' ' | '>' | null;
}

/** Declarations that make an element and everything in it invisible or unreadable. */
function hides(property: string, value: string): boolean {
  const number = Number.parseFloat(value);
  switch (property) {
    case 'display':
      return value === 'none';
    case 'visibility':
      return value === 'hidden' || value === 'collapse';
    case 'content-visibility':
      return value === 'hidden';
    case 'opacity':
      return number === 0;
    case 'font-size':
      return number === 0;
    case 'transform':
      return /^scale[xy]?\(\s*0(?:\.0*)?\s*\)$/u.test(value);
    default:
      return false;
  }
}

/**
 * Splits a selector into compounds, or returns null when it uses anything this check cannot
 * decide statically (attributes, pseudo-classes other than `:root`, pseudo-elements, sibling
 * combinators, nesting). Undecidable selectors are skipped, never reported.
 */
function compounds(selector: csstree.Selector): Compound[] | null {
  const result: Compound[] = [{ simples: [], combinator: null }];
  for (const node of selector.children) {
    const current = result.at(-1);
    if (!current) return null;
    switch (node.type) {
      case 'TypeSelector':
        current.simples.push({ kind: 'type', name: node.name.toLowerCase() });
        break;
      case 'ClassSelector':
        current.simples.push({ kind: 'class', name: node.name });
        break;
      case 'IdSelector':
        current.simples.push({ kind: 'id', name: node.name });
        break;
      case 'PseudoClassSelector':
        if (node.name.toLowerCase() !== 'root' || node.children) return null;
        current.simples.push({ kind: 'type', name: 'html' });
        break;
      case 'Combinator':
        if (node.name !== ' ' && node.name !== '>') return null;
        result.push({ simples: [], combinator: node.name });
        break;
      default:
        return null;
    }
  }
  return result.every((item) => item.simples.length > 0) ? result : null;
}

function compoundMatches(compound: Compound, element: ElementInfo): boolean {
  return compound.simples.every((simple) => {
    if (simple.kind === 'type') return simple.name === '*' || simple.name === element.tag;
    if (simple.kind === 'class') return element.classes.includes(simple.name);
    return element.id === simple.name;
  });
}

/** Whether the selector matches some element of the chain, given that element's ancestors. */
function matchesChain(parts: Compound[], chain: readonly ElementInfo[]): boolean {
  const from = (part: number, element: number): boolean => {
    const compound = parts[part];
    const info = chain[element];
    if (!compound || !info || !compoundMatches(compound, info)) return false;
    if (part === 0) return true;
    if (compound.combinator === '>') return element > 0 && from(part - 1, element - 1);
    for (let ancestor = element - 1; ancestor >= 0; ancestor--)
      if (from(part - 1, ancestor)) return true;
    return false;
  };
  return chain.some((_, index) => from(parts.length - 1, index));
}

function onlyForPrint(atrule: csstree.Atrule | null | undefined): boolean {
  if (!atrule || atrule.name.toLowerCase() !== 'media' || !atrule.prelude) return false;
  const prelude = csstree.generate(atrule.prelude).toLowerCase();
  return /\bprint\b/u.test(prelude) && !/\b(?:screen|all)\b/u.test(prelude);
}

/**
 * Rules of a stylesheet that would hide an element of `chain` (from `<html>` to the element that
 * must stay visible, e.g. the article). A static approximation of the browser check in Phase 6:
 * it ignores the cascade, so a hiding rule is reported even if a later rule overrides it, and it
 * only reports selectors it can match with certainty.
 */
export function findHidingRules(css: string, chain: readonly ElementInfo[]): HidingRule[] {
  const ast = csstree.parse(css, { positions: true, parseValue: false });
  const found: HidingRule[] = [];
  csstree.walk(ast, {
    visit: 'Rule',
    enter(node: csstree.Rule) {
      if (onlyForPrint(this.atrule)) return;
      if (node.prelude.type !== 'SelectorList') return;
      const hiding: string[] = [];
      for (const child of node.block.children) {
        if (child.type !== 'Declaration') continue;
        const value = csstree.generate(child.value).trim().toLowerCase();
        if (hides(child.property.toLowerCase(), value)) hiding.push(`${child.property}: ${value}`);
      }
      if (!hiding.length) return;
      for (const selector of node.prelude.children) {
        if (selector.type !== 'Selector') continue;
        const parts = compounds(selector);
        if (!parts || !matchesChain(parts, chain)) continue;
        for (const declaration of hiding)
          found.push({
            selector: csstree.generate(selector),
            declaration,
            line: node.loc?.start.line,
            column: node.loc?.start.column,
          });
      }
    },
  });
  return found;
}
