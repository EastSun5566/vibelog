import type { DesignWorkspace } from '../design/workspace.js';

/**
 * How much a change can affect layout, for the inspection strategy (spec §17):
 * - `style`: colors and similar paint-only values: validate, then finalize;
 * - `layout`: templates or layout-affecting CSS: inspect, optionally repair;
 * - `redesign`: the layout template, several templates or a large stylesheet change: inspect with
 *   screenshots, optionally repair.
 */
export type ChangeScope = 'none' | 'style' | 'layout' | 'redesign';

/** Properties that change how things look but not where they are or whether they show. */
const PAINT = new Set([
  'color',
  'background',
  'background-color',
  'background-image',
  'border-color',
  'border-block-color',
  'border-inline-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'outline-color',
  'text-decoration',
  'text-decoration-color',
  'text-underline-offset',
  'accent-color',
  'caret-color',
  'box-shadow',
  'text-shadow',
  'fill',
  'stroke',
  'transition',
  'cursor',
]);
const COLOR_VALUE =
  /^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\(.*\)|transparent|currentcolor|[a-z]+)$/iu;

const LARGE_STYLESHEET_CHANGE = 60;

/** Declarations in lines that were added to a stylesheet (order-insensitive line diff). */
function addedDeclarations(before: string, after: string): { count: number; layout: boolean } {
  const old = new Map<string, number>();
  for (const line of before.split('\n')) old.set(line.trim(), (old.get(line.trim()) ?? 0) + 1);
  let count = 0;
  let layout = false;
  for (const raw of after.split('\n')) {
    const line = raw.trim();
    const seen = old.get(line) ?? 0;
    if (seen > 0) {
      old.set(line, seen - 1);
      continue;
    }
    if (!line) continue;
    count += 1;
    // A rule's body may share the line with its selector: `.a { color: red; width: 3rem }`.
    const body = line.includes('{') ? line.slice(line.indexOf('{') + 1) : line;
    for (const declaration of body.split(/[;}]/u)) {
      const colon = declaration.indexOf(':');
      if (colon < 0) continue;
      const property = declaration.slice(0, colon).trim().toLowerCase();
      const value = declaration
        .slice(colon + 1)
        .trim()
        .replace(/\s*!important$/u, '');
      if (!/^-?-?[a-z][a-z0-9-]*$/u.test(property)) continue;
      const paint = property.startsWith('--') ? COLOR_VALUE.test(value) : PAINT.has(property);
      if (!paint) layout = true;
    }
  }
  return { count, layout };
}

export function changeScope(before: DesignWorkspace, after: DesignWorkspace): ChangeScope {
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  const changed = [...paths].filter((path) => before.files[path] !== after.files[path]);
  if (!changed.length) return 'none';
  const templates = changed.filter((path) => path.endsWith('.liquid'));
  if (changed.includes('manifest.json') || templates.some((path) => path.startsWith('layout')))
    return 'redesign';
  if (templates.length >= 2) return 'redesign';
  let lines = 0;
  let layout = templates.length > 0;
  for (const path of changed.filter((item) => item.endsWith('.css'))) {
    const added = addedDeclarations(before.files[path] ?? '', after.files[path] ?? '');
    lines += added.count;
    layout ||= added.layout;
  }
  if (lines > LARGE_STYLESHEET_CHANGE) return 'redesign';
  return layout ? 'layout' : 'style';
}
