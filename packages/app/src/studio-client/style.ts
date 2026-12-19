/**
 * The Style panel's view of a design: a few CSS variables in the `:root` block of its stylesheet.
 * The panel edits that text, so a change goes through the same preview, undo and save as any edit.
 */

export type Mode = 'light' | 'dark';
export type FontKey = 'sans' | 'serif' | 'mono';

/** The properties the panel reads and writes; the default design declares all of them. */
type Property =
  | 'color-scheme'
  | '--background'
  | '--surface'
  | '--text'
  | '--muted'
  | '--border'
  | '--accent'
  | '--font-body';
type Values = Partial<Record<Property, string>>;

/** The tokens a design must declare for the panel; `DESIGN_TOKENS` in core, kept equal by a test. */
export const REQUIRED_TOKENS: readonly Property[] = [
  '--background',
  '--text',
  '--accent',
  '--font-body',
];

export const FONTS: Record<FontKey, { label: string; stack: string }> = {
  sans: {
    label: 'Sans',
    stack: 'system-ui, -apple-system, "Segoe UI", "Noto Sans TC", "PingFang TC", sans-serif',
  },
  serif: {
    label: 'Serif',
    stack: '"Iowan Old Style", "Palatino Linotype", Georgia, "Noto Serif TC", "Songti TC", serif',
  },
  mono: {
    label: 'Mono',
    stack: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  },
};

const NEUTRALS: Record<Mode, Values> = {
  light: {
    'color-scheme': 'light',
    '--background': '#ffffff',
    '--surface': '#f7f7f5',
    '--text': '#1f2328',
    '--muted': '#59636e',
    '--border': '#d0d7de',
  },
  dark: {
    'color-scheme': 'dark',
    '--background': '#16181d',
    '--surface': '#1f232a',
    '--text': '#e6e8eb',
    '--muted': '#9aa4b2',
    '--border': '#323842',
  },
};

export interface Theme {
  key: string;
  label: string;
  values: Values;
}

export const THEMES: Theme[] = [
  {
    key: 'classic',
    label: 'Classic',
    values: { ...NEUTRALS.light, '--accent': '#075985', '--font-body': FONTS.sans.stack },
  },
  {
    key: 'paper',
    label: 'Paper',
    values: {
      'color-scheme': 'light',
      '--background': '#fbf8f3',
      '--surface': '#f1eadf',
      '--text': '#1f1d1a',
      '--muted': '#6b655c',
      '--border': '#e4ddd2',
      '--accent': '#c2410c',
      '--font-body': FONTS.serif.stack,
    },
  },
  {
    key: 'forest',
    label: 'Forest',
    values: {
      'color-scheme': 'light',
      '--background': '#f6f8f4',
      '--surface': '#eaf0e6',
      '--text': '#1c2a1f',
      '--muted': '#5b6b5e',
      '--border': '#d5dfd0',
      '--accent': '#2f6b3a',
      '--font-body': FONTS.serif.stack,
    },
  },
  {
    key: 'night',
    label: 'Night',
    values: { ...NEUTRALS.dark, '--accent': '#7cc4fa', '--font-body': FONTS.sans.stack },
  },
  {
    key: 'terminal',
    label: 'Terminal',
    values: {
      'color-scheme': 'dark',
      '--background': '#0f1411',
      '--surface': '#171f1a',
      '--text': '#d7e4da',
      '--muted': '#8aa093',
      '--border': '#2a352e',
      '--accent': '#5fd68a',
      '--font-body': FONTS.mono.stack,
    },
  },
];

export const ACCENTS = [
  { name: 'Blue', value: '#075985' },
  { name: 'Vermilion', value: '#c2410c' },
  { name: 'Green', value: '#2f6b3a' },
  { name: 'Violet', value: '#7c3aed' },
  { name: 'Pink', value: '#be185d' },
  { name: 'Sky', value: '#7cc4fa' },
  { name: 'Amber', value: '#f5b041' },
];

const ROOT = /:root\s*\{([^{}]*)\}/u;
const HEX = /^#[0-9a-f]{6}$/iu;

/** Mirrored by `readRootTokens` in core, which the token check uses; a test keeps them equal. */
function read(css: string): Values | null {
  const block = ROOT.exec(css)?.[1];
  if (block === undefined) return null;
  const values: Values = {};
  for (const match of block.matchAll(/(color-scheme|--[a-z-]+)\s*:\s*([^;]+?)\s*(?:;|$)/giu)) {
    const [, name, value] = match;
    if (name && value?.trim()) values[name as Property] = value.trim();
  }
  return values;
}

/** What the panel shows for a stylesheet, or null when it lacks the variables to edit. */
export interface StyleState {
  mode: Mode;
  accent: string;
  font: FontKey | null;
  theme: string | null;
  values: Values;
}

const normalize = (value: string | undefined) => (value ?? '').replace(/\s+/gu, ' ').trim();
const sameColor = (left: string | undefined, right: string | undefined) =>
  normalize(left).toLowerCase() === normalize(right).toLowerCase();

export function readStyle(css: string): StyleState | null {
  const values = read(css);
  if (!values || REQUIRED_TOKENS.some((name) => values[name] === undefined)) return null;
  const mode: Mode = normalize(values['color-scheme']).startsWith('dark') ? 'dark' : 'light';
  const font =
    (Object.keys(FONTS) as FontKey[]).find(
      (key) => normalize(FONTS[key].stack) === normalize(values['--font-body']),
    ) ?? null;
  const theme =
    THEMES.find((item) =>
      (Object.entries(item.values) as [Property, string][]).every(([name, value]) =>
        sameColor(values[name], value),
      ),
    )?.key ?? null;
  return { mode, accent: values['--accent'] ?? '', font, theme, values };
}

/** The stylesheet with these properties set in its `:root` block; other text is kept as is. */
export function writeStyle(css: string, changes: Values): string {
  const match = ROOT.exec(css);
  if (match?.[1] === undefined) return css;
  let block = match[1];
  for (const [name, value] of Object.entries(changes) as [Property, string][]) {
    // Every declaration of the property: the browser uses the last one, and so does read().
    // The block's last declaration may have no semicolon.
    const pattern = new RegExp(`((?:^|[;{\\s])${name}\\s*:\\s*)[^;]*?(\\s*)(?:;|$)`, 'gu');
    if (pattern.test(block))
      block = block.replace(
        pattern,
        (_, head: string, space: string) => `${head}${value};${space}`,
      );
    else {
      const body = block.replace(/\s*$/u, '');
      const separator = body.trim() === '' || body.endsWith(';') ? '' : ';';
      block = `${body}${separator}\n  ${name}: ${value};\n`;
    }
  }
  return css.slice(0, match.index) + `:root {${block}}` + css.slice(match.index + match[0].length);
}

export const applyTheme = (css: string, theme: Theme) => writeStyle(css, theme.values);
export const applyMode = (css: string, mode: Mode) => writeStyle(css, NEUTRALS[mode]);
export const applyFont = (css: string, font: FontKey) =>
  writeStyle(css, { '--font-body': FONTS[font].stack });
export function applyAccent(css: string, accent: string): string {
  return HEX.test(accent) ? writeStyle(css, { '--accent': accent.toLowerCase() }) : css;
}

function luminance(hex: string): number | null {
  if (!HEX.test(hex)) return null;
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** The WCAG contrast ratio of two #rrggbb colors, or null when either is not one. */
export function contrast(left: string, right: string): number | null {
  const a = luminance(left.trim());
  const b = luminance(right.trim());
  if (a === null || b === null) return null;
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** The stylesheet the Style panel edits: the manifest's first one, else the default's. */
export function stylesheetOf(files: Readonly<Record<string, string>>): string {
  try {
    const manifest = JSON.parse(files['manifest.json'] ?? '{}') as { styles?: unknown };
    const [first] = Array.isArray(manifest.styles) ? (manifest.styles as unknown[]) : [];
    if (typeof first === 'string' && files[first] !== undefined) return first;
  } catch {
    // An unreadable manifest is reported by the diagnostics; fall back to the default path.
  }
  return 'styles/theme.css';
}
