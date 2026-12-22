/**
 * The curated looks a design starts from, and Blog DNA: a starting look read from the writer's
 * notes (ADR-036). Pure, with no Node imports, so the Studio client imports it too
 * (`@vibelog/core/style`).
 */
import type { SourceProfile } from '../source/profile.js';
import type { DesignKnob, DesignWorkspace } from './workspace.js';

export { contrast as rgbContrast, fromHex, readableColor, toHex, type Rgb } from './color.js';
export type { DesignKnob };

export type Mode = 'light' | 'dark';
export type FontKey = 'sans' | 'serif' | 'mono';
/** Values of `:root` properties, such as `--accent` or `color-scheme`. */
export type RootValues = Readonly<Record<string, string>>;

export const FONTS: Readonly<Record<FontKey, { label: string; stack: string }>> = {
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
    // Monospace fonts have no CJK glyphs: a CJK sans follows them (ADR-040).
    stack:
      'ui-monospace, SFMono-Regular, Menlo, Consolas, "Noto Sans TC", "PingFang TC", monospace',
  },
};

/** Stacks a font had before, still recognised as that font when a design was saved with them. */
export const PREVIOUS_FONT_STACKS: Readonly<Partial<Record<FontKey, readonly string[]>>> = {
  mono: ['ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'],
};

export const NEUTRALS: Readonly<Record<Mode, RootValues>> = {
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
  values: RootValues;
}

export const THEMES: readonly Theme[] = [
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

const ROOT = /:root\s*\{([^{}]*)\}/u;

/** The stylesheet with these properties set in its first `:root` block; other text is kept. */
export function writeRootTokens(css: string, changes: RootValues): string {
  const match = ROOT.exec(css);
  if (match?.[1] === undefined) return css;
  let block = match[1];
  for (const [name, value] of Object.entries(changes)) {
    // Every declaration of the property: the browser uses the last one, and so does a reader.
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

const KNOB_UNIT_SET = new Set(['rem', 'em', 'px', '%', '']);
const KNOB_TOKEN = /^--[a-z][a-z-]{0,39}$/u;
const KNOB_LIMIT = 4;

/**
 * The knobs a design's manifest declares (ADR-038), for the Style panel: well-formed entries
 * only, at most four. The workspace check (`checkDesignKnobs`) reports the rest; a manifest that
 * is not JSON has none.
 */
export function readKnobs(manifest: string | undefined): DesignKnob[] {
  let knobs: unknown;
  try {
    knobs = (JSON.parse(manifest ?? '{}') as { knobs?: unknown }).knobs;
  } catch {
    return [];
  }
  if (!Array.isArray(knobs)) return [];
  const finite = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value);
  return (
    (knobs as Partial<Record<keyof DesignKnob, unknown>>[])
      .filter(
        (knob): knob is DesignKnob =>
          typeof knob.label === 'string' &&
          knob.label.trim() !== '' &&
          typeof knob.token === 'string' &&
          KNOB_TOKEN.test(knob.token) &&
          typeof knob.unit === 'string' &&
          KNOB_UNIT_SET.has(knob.unit) &&
          finite(knob.min) &&
          finite(knob.max) &&
          finite(knob.step) &&
          knob.min < knob.max &&
          knob.step > 0,
      )
      // One slider per token, as the workspace check asks; an unsaved edit may still repeat one.
      .filter((knob, index, all) => all.findIndex((other) => other.token === knob.token) === index)
      .slice(0, KNOB_LIMIT)
  );
}

const KNOB_VALUE = /^(-?(?:\d+\.?\d*|\.\d+))(rem|em|px|%)?$/u;

/** A knob's position: its token's number in the first `:root` rule, or null if it has none. */
export function knobValue(css: string, knob: DesignKnob): number | null {
  const block = ROOT.exec(css)?.[1];
  if (block === undefined) return null;
  let value: string | undefined;
  for (const match of block.matchAll(/(--[a-z-]+)\s*:\s*([^;]+?)\s*(?:;|$)/giu))
    if (match[1] === knob.token) value = match[2]?.trim();
  const parsed = value === undefined ? null : KNOB_VALUE.exec(value);
  if (!parsed || (parsed[2] ?? '') !== knob.unit) return null;
  return Number(parsed[1]);
}

/** The stylesheet with the knob moved to `value`, snapped to its steps and kept in its range. */
export function writeKnob(css: string, knob: DesignKnob, value: number): string {
  const steps = Math.round((value - knob.min) / knob.step);
  const snapped = Math.min(knob.max, Math.max(knob.min, knob.min + steps * knob.step));
  // Rounded to the step's decimals, so 1.2 never becomes 1.2000000000000002.
  const places = (number: number) => (String(number).split('.')[1] ?? '').length;
  const text = String(
    Number(snapped.toFixed(Math.min(Math.max(places(knob.step), places(knob.min)), 6))),
  );
  return writeRootTokens(css, { [knob.token]: `${text}${knob.unit}` });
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

/** The default design's column width, kept when no rule asks for another. */
export const DEFAULT_CONTENT_WIDTH = '46rem';
const WIDE_CONTENT_WIDTH = '52rem';

/** One thing seen in the writer's notes and what the starting look does about it. */
export interface BlogDnaNote {
  saw: string;
  chose: string;
}

/** A starting look read from the writer's notes: a curated theme and a column width. */
export interface BlogDna {
  /** The rule that decided it. */
  basis: 'code' | 'images' | 'long' | 'default';
  /** A key of `THEMES`. */
  theme: string;
  /** A value for `--content-width`, or null to keep the default. */
  contentWidth: string | null;
  /** Why, in plain words; empty when the default look fits. */
  notes: BlogDnaNote[];
}

/**
 * Deterministic rules over the source profile; no model reads the notes (ADR-036). The first
 * rule that matches decides. `language` is taken for rules to come and decides nothing yet.
 */
export function blogDna(input: { profile: SourceProfile; language: string }): BlogDna {
  const { profile } = input;
  if (profile.codeUsage === 'frequent')
    return {
      basis: 'code',
      theme: 'classic',
      contentWidth: WIDE_CONTENT_WIDTH,
      notes: [{ saw: 'Code in most posts', chose: 'a sans font and a wider column for code' }],
    };
  if (profile.imageUsage === 'frequent')
    return {
      basis: 'images',
      theme: 'classic',
      contentWidth: WIDE_CONTENT_WIDTH,
      notes: [{ saw: 'Images in most posts', chose: 'a wider column for pictures' }],
    };
  if (profile.averageLength === 'long')
    return {
      basis: 'long',
      theme: 'paper',
      contentWidth: null,
      notes: [{ saw: 'Long reads', chose: 'a warm paper look with a serif font' }],
    };
  return { basis: 'default', theme: 'classic', contentWidth: null, notes: [] };
}

/** One of the starting looks offered side by side (ADR-037): a curated theme at a column width. */
export interface BlogDirection {
  /** The theme's key, unique among the directions offered together. */
  key: string;
  label: string;
  /** A value for `--content-width`, or null to keep the default. */
  contentWidth: string | null;
  /** What sets it apart, in plain words: typeface, light or dark, and tone. */
  traits: string[];
  /** The direction the writer's notes suggest. */
  suggested: boolean;
}

/** A word for each theme's tone, beside its typeface and light or dark. */
const THEME_TONES: Readonly<Record<string, string>> = {
  classic: 'Cool',
  paper: 'Warm',
  forest: 'Earthy',
  night: 'Calm',
  terminal: 'Code-like',
};

/** The typeface, light or dark, and tone of a theme. */
export function themeTraits(theme: Theme): string[] {
  const font = (Object.keys(FONTS) as FontKey[]).find(
    (key) => FONTS[key].stack === theme.values['--font-body'],
  );
  const tone = THEME_TONES[theme.key];
  return [
    ...(font ? [FONTS[font].label] : []),
    theme.values['color-scheme']?.startsWith('dark') ? 'Dark' : 'Light',
    ...(tone ? [tone] : []),
  ];
}

/** The other two directions for each rule: apart in typeface, in light or dark, and in tone. */
const ALTERNATIVES: Readonly<Record<BlogDna['basis'], readonly [string, string]>> = {
  code: ['terminal', 'paper'],
  images: ['paper', 'night'],
  long: ['classic', 'night'],
  default: ['paper', 'night'],
};

/**
 * Three starting looks: the one the notes suggest first, then two that differ from it. All
 * keep the suggested column width, which follows the content rather than the taste.
 */
export function blogDirections(dna: BlogDna): BlogDirection[] {
  return [dna.theme, ...ALTERNATIVES[dna.basis]]
    .flatMap((key) => THEMES.filter((item) => item.key === key))
    .map((theme, index) => ({
      key: theme.key,
      label: theme.label,
      contentWidth: dna.contentWidth,
      traits: themeTraits(theme),
      suggested: index === 0,
    }));
}

/** The `:root` values of a theme at a column width. */
function lookValues(themeKey: string, contentWidth: string | null): RootValues {
  const theme = THEMES.find((item) => item.key === themeKey) ?? THEMES[0];
  return {
    ...theme?.values,
    '--content-width': contentWidth ?? DEFAULT_CONTENT_WIDTH,
  };
}

/** The `:root` values a Blog DNA sets: its theme's, and the column width. */
export const blogDnaValues = (dna: BlogDna): RootValues => lookValues(dna.theme, dna.contentWidth);

/** The `:root` values a direction sets: its theme's, and the column width. */
export const directionValues = (direction: BlogDirection): RootValues =>
  lookValues(direction.key, direction.contentWidth);

function writeLook(design: DesignWorkspace, values: RootValues): DesignWorkspace {
  const path = stylesheetOf(design.files);
  const css = design.files[path];
  if (css === undefined) return design;
  const next = writeRootTokens(css, values);
  return next === css ? design : { ...design, files: { ...design.files, [path]: next } };
}

/** The design with the Blog DNA's look in its main stylesheet; unchanged when it has no notes. */
export function applyBlogDna(design: DesignWorkspace, dna: BlogDna): DesignWorkspace {
  return dna.notes.length ? writeLook(design, blogDnaValues(dna)) : design;
}

/** The design with a direction's look in its main stylesheet. */
export const applyDirection = (design: DesignWorkspace, direction: BlogDirection) =>
  writeLook(design, directionValues(direction));
