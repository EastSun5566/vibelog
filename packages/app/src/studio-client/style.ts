/**
 * The Style panel's view of a design: a few CSS variables in the `:root` block of its stylesheet.
 * The panel edits that text, so a change goes through the same preview, undo and save as any edit.
 */

import {
  blogDnaValues,
  DEFAULT_CONTENT_WIDTH,
  directionValues,
  FONTS,
  NEUTRALS,
  PREVIOUS_FONT_STACKS,
  THEMES,
  writeRootTokens,
  type BlogDirection,
  type BlogDna,
  type FontKey,
  type Mode,
  type RootValues,
  type Theme,
} from '@vibelog/core/style';

export {
  blogDirections,
  FONTS,
  fromHex,
  knobValue,
  NEUTRALS,
  readableColor,
  readKnobs,
  rgbContrast,
  stylesheetOf,
  THEMES,
  toHex,
  writeKnob,
} from '@vibelog/core/style';
export type {
  BlogDirection,
  BlogDna,
  DesignKnob,
  FontKey,
  Mode,
  Rgb,
  Theme,
} from '@vibelog/core/style';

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
export type Values = Partial<Record<Property, string>>;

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
  const body = normalize(values['--font-body']);
  const font =
    (Object.keys(FONTS) as FontKey[]).find(
      (key) =>
        normalize(FONTS[key].stack) === body ||
        PREVIOUS_FONT_STACKS[key]?.some((stack) => normalize(stack) === body),
    ) ?? null;
  // A stack the font had before counts as the font, for the theme too.
  const current = font ? { ...values, '--font-body': FONTS[font].stack } : values;
  const theme =
    THEMES.find((item) =>
      (Object.entries(item.values) as [Property, string][]).every(([name, value]) =>
        sameColor(current[name], value),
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
export const applyDefaultLook = (css: string) => writeStyle(css, DEFAULT_LOOK);
const hasValues = (style: StyleState, look: RootValues) =>
  Object.entries(look).every(([name, value]) => sameColor(style.values[name as Property], value));
/** Whether the stylesheet has the suggested look (`dna`) or, without one, the default look. */
export const hasLook = (style: StyleState, dna?: BlogDna) =>
  hasValues(style, dna ? blogDnaValues(dna) : DEFAULT_LOOK);
/** A starting direction (ADR-037): its theme at its column width. */
export const applyDirection = (css: string, direction: BlogDirection) =>
  writeStyle(css, directionValues(direction));
export const hasDirection = (style: StyleState, direction: BlogDirection) =>
  hasValues(style, directionValues(direction));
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

/** The contrast of one token on another in the stylesheet's `:root`, when both are #rrggbb. */
export function tokenContrast(css: string, token: string, against: string): number | null {
  const values = read(css) as Record<string, string | undefined> | null;
  return contrast(values?.[token] ?? '', values?.[against] ?? '');
}

/**
 * Dice and Shuffle (ADR-037) draw only from curated values. A random accent must reach this
 * contrast on the page background, which is stricter than the panel's warning at 3, so a link in
 * a random look always reads as one.
 */
export const RANDOM_ACCENT_CONTRAST = 4.5;
export type Random = () => number;

/** The curated accents a link reads well in on this background. */
export const safeAccents = (background: string) =>
  ACCENTS.filter((accent) => (contrast(accent.value, background) ?? 0) >= RANDOM_ACCENT_CONTRAST);

function pick<T>(items: readonly T[], random: Random): T | undefined {
  return items[Math.min(items.length - 1, Math.floor(random() * items.length))];
}

/** Another curated theme; its own accent and typeface come with it. */
export function rollTheme(css: string, random: Random = Math.random): string {
  const style = readStyle(css);
  if (!style) return css;
  const theme = pick(
    THEMES.filter((item) => item.key !== style.theme),
    random,
  );
  return theme ? applyTheme(css, theme) : css;
}

/** Another curated accent that reads well on the current background. */
export function rollAccent(css: string, random: Random = Math.random): string {
  const style = readStyle(css);
  if (!style) return css;
  const accent = pick(
    safeAccents(style.values['--background'] ?? '').filter(
      (item) => !sameColor(item.value, style.accent),
    ),
    random,
  );
  return accent ? applyAccent(css, accent.value) : css;
}

/** Another of the three typefaces. */
export function rollFont(css: string, random: Random = Math.random): string {
  const style = readStyle(css);
  if (!style) return css;
  const font = pick(
    (Object.keys(FONTS) as FontKey[]).filter((key) => key !== style.font),
    random,
  );
  return font ? applyFont(css, font) : css;
}

/**
 * A random look: any curated theme, with any accent that reads well on it and any typeface, other
 * than the current one. The column width and every other value are kept.
 */
export function shuffleAll(css: string, random: Random = Math.random): string {
  const style = readStyle(css);
  if (!style) return css;
  const looks = THEMES.flatMap((theme) =>
    safeAccents(theme.values['--background'] ?? '').flatMap((accent) =>
      (Object.keys(FONTS) as FontKey[]).map((font): RootValues => ({
        ...theme.values,
        '--accent': accent.value,
        '--font-body': FONTS[font].stack,
      })),
    ),
  ).filter((look) => !hasValues(style, look));
  const look = pick(looks, random);
  return look ? writeStyle(css, look) : css;
}
