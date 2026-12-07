import * as csstree from 'css-tree';
import { error, type Diagnostic } from '../shared/diagnostics.js';

/** At-rules a design may use. `@import`, `@font-face`, `@namespace` and the rest are rejected. */
export const ALLOWED_AT_RULES: ReadonlySet<string> = new Set([
  'media',
  'supports',
  'container',
  'layer',
  'keyframes',
  'property',
  'scope',
  'starting-style',
]);

/**
 * Functions a design may call, after CSS escapes are decoded. An allowlist, so resource-loading
 * functions (`url`, `src`, `image-set`, `image`, `element`, `cross-fade`, `paint`…) are rejected
 * together with any function added to CSS later.
 */
export const ALLOWED_FUNCTIONS: ReadonlySet<string> = new Set([
  // Math and references
  'calc',
  'min',
  'max',
  'clamp',
  'var',
  'round',
  'mod',
  'rem',
  'abs',
  'sign',
  'sin',
  'cos',
  'tan',
  'asin',
  'acos',
  'atan',
  'atan2',
  'pow',
  'sqrt',
  'hypot',
  'log',
  'exp',
  'calc-size',
  // Colors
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
  'color-mix',
  'light-dark',
  'contrast-color',
  // Images that load nothing
  'linear-gradient',
  'radial-gradient',
  'conic-gradient',
  'repeating-linear-gradient',
  'repeating-radial-gradient',
  'repeating-conic-gradient',
  // Layout
  'repeat',
  'minmax',
  'fit-content',
  'anchor',
  'anchor-size',
  'inset',
  'circle',
  'ellipse',
  'polygon',
  'xywh',
  'rect',
  // Transforms, filters, timing
  'translate',
  'translatex',
  'translatey',
  'translatez',
  'translate3d',
  'rotate',
  'rotatex',
  'rotatey',
  'rotatez',
  'rotate3d',
  'scale',
  'scalex',
  'scaley',
  'scalez',
  'scale3d',
  'skew',
  'skewx',
  'skewy',
  'matrix',
  'matrix3d',
  'perspective',
  'blur',
  'brightness',
  'contrast',
  'drop-shadow',
  'grayscale',
  'hue-rotate',
  'invert',
  'opacity',
  'saturate',
  'sepia',
  'cubic-bezier',
  'steps',
  'linear',
  'scroll',
  'view',
  // Generated content and conditions
  'counter',
  'counters',
  'selector',
  'style',
]);

const BLOCKED_PROPERTIES = new Set(['behavior', '-moz-binding']);

export const CSS_LIMITS = { maxRules: 5_000 } as const;

export interface CssCheck {
  /** Canonical CSS generated from the checked syntax tree; null when there are errors. */
  css: string | null;
  diagnostics: Diagnostic[];
}

function decode(name: string): string {
  return csstree.ident.decode(name).toLowerCase();
}

/** Re-checks text the parser could not structure, e.g. invalid custom property values. */
function checkRaw(value: string, report: (message: string) => void): void {
  csstree.tokenize(value, (type, start, end) => {
    const text = value.slice(start, end);
    if (type === csstree.tokenTypes.Url) report('url() is not allowed');
    else if (type === csstree.tokenTypes.Function) {
      const name = decode(text.slice(0, -1));
      if (!ALLOWED_FUNCTIONS.has(name)) report(`${name}() is not allowed`);
    } else if (type === csstree.tokenTypes.AtKeyword) report('At-rules are not allowed here');
  });
}

function check(ast: csstree.CssNode, path: string | undefined): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  let at: csstree.CssLocation | null | undefined;
  const report = (code: string, message: string) =>
    diagnostics.push(
      error(code, message, path, { line: at?.start.line, column: at?.start.column }),
    );
  let rules = 0;
  csstree.walk(ast, (node) => {
    // Positions are only kept for stylesheets, where they point into the design's own file.
    at = node.loc ?? at;
    switch (node.type) {
      case 'Atrule': {
        const name = decode(node.name);
        if (!ALLOWED_AT_RULES.has(name))
          report('css.at-rule-not-allowed', `@${name} is not allowed`);
        break;
      }
      case 'Url':
        report('css.url-not-allowed', 'url() is not allowed; designs cannot load resources');
        break;
      case 'Function': {
        const name = decode(node.name);
        if (!ALLOWED_FUNCTIONS.has(name))
          report('css.function-not-allowed', `${name}() is not allowed`);
        break;
      }
      case 'Declaration': {
        const property = decode(node.property);
        if (BLOCKED_PROPERTIES.has(property))
          report('css.property-not-allowed', `${property} is not allowed`);
        break;
      }
      case 'Raw':
        checkRaw(node.value, (message) => report('css.raw-value-not-allowed', message));
        break;
      case 'Rule':
        rules += 1;
        break;
      default:
        break;
    }
  });
  at = undefined;
  if (rules > CSS_LIMITS.maxRules)
    report('css.too-many-rules', `More than ${String(CSS_LIMITS.maxRules)} rules`);
  return diagnostics;
}

function parse(source: string, context: 'stylesheet' | 'declarationList', path?: string) {
  const diagnostics: Diagnostic[] = [];
  const positions = context === 'stylesheet';
  const ast = csstree.parse(source, {
    context,
    parseValue: true,
    parseCustomProperty: true,
    positions,
    onParseError(parseError) {
      const { line, column } = parseError as { line?: number; column?: number };
      diagnostics.push(
        error('css.syntax', parseError.message, path, positions ? { line, column } : {}),
      );
    },
  });
  return { ast, diagnostics };
}

/** Checks a design stylesheet and returns canonical CSS built from its syntax tree. */
export function checkStylesheet(source: string, path?: string): CssCheck {
  const { ast, diagnostics } = parse(source, 'stylesheet', path);
  diagnostics.push(...check(ast, path));
  return { css: diagnostics.length ? null : csstree.generate(ast), diagnostics };
}

/** Checks a `style` attribute with the same policy as stylesheets. */
export function checkInlineStyle(source: string, path?: string): CssCheck {
  const { ast, diagnostics } = parse(source, 'declarationList', path);
  diagnostics.push(...check(ast, path));
  return { css: diagnostics.length ? null : csstree.generate(ast), diagnostics };
}
