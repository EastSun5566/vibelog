/**
 * The Style panel's view of a design: a few CSS variables in the `:root` block of its stylesheet.
 * The panel edits that text, so a change goes through the same preview, undo and save as any edit.
 */

import {
  blogDnaValues,
  DEFAULT_CONTENT_WIDTH,
  FONTS,
  NEUTRALS,
  THEMES,
  writeRootTokens,
  type BlogDna,
  type FontKey,
  type Mode,
  type RootValues,
  type Theme,
} from '@vibelog/core/style';

export { FONTS, stylesheetOf, THEMES } from '@vibelog/core/style';
export type { BlogDna, FontKey, Mode, Theme } from '@vibelog/core/style';

/** The properties the panel reads and writes; the default design declares all of them. */
type Property =
  | 'color-scheme'
  | '--background'
  | '--surface'
  | '--text'
  | '--muted'
  | '--border'
  | '--accent'
  | '--font-body'
  | '--content-width';
type Values = Partial<Record<Property, string>>;

/** The tokens a design must declare for the panel; `DESIGN_TOKENS` in core, kept equal by a test. */
export const REQUIRED_TOKENS: readonly Property[] = [
  '--background',
  '--text',
  '--accent',
  '--font-body',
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
  return writeRootTokens(css, changes as Record<string, string>);
}

export const applyTheme = (css: string, theme: Theme) => writeStyle(css, theme.values);

/** The look a blog's notes suggest (ADR-036), and the default one to go back to. */
const DEFAULT_LOOK: RootValues = {
  ...THEMES[0]?.values,
  '--content-width': DEFAULT_CONTENT_WIDTH,
};
export const applyDna = (css: string, dna: BlogDna) => writeStyle(css, blogDnaValues(dna));
export const applyDefaultLook = (css: string) => writeStyle(css, DEFAULT_LOOK);
/** Whether the stylesheet has the suggested look (`dna`) or, without one, the default look. */
export function hasLook(style: StyleState, dna?: BlogDna): boolean {
  const look = dna ? blogDnaValues(dna) : DEFAULT_LOOK;
  return Object.entries(look).every(([name, value]) =>
    sameColor(style.values[name as Property], value),
  );
}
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
