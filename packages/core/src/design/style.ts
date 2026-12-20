/**
 * The curated looks a design starts from, and Blog DNA: a starting look read from the writer's
 * notes (ADR-036). Pure, with no Node imports, so the Studio client imports it too
 * (`@vibelog/core/style`).
 */
import type { SourceProfile } from '../source/profile.js';
import type { DesignWorkspace } from './workspace.js';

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
    stack: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  },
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
      theme: 'classic',
      contentWidth: WIDE_CONTENT_WIDTH,
      notes: [{ saw: 'Code in most posts', chose: 'a sans font and a wider column for code' }],
    };
  if (profile.imageUsage === 'frequent')
    return {
      theme: 'classic',
      contentWidth: WIDE_CONTENT_WIDTH,
      notes: [{ saw: 'Images in most posts', chose: 'a wider column for pictures' }],
    };
  if (profile.averageLength === 'long')
    return {
      theme: 'paper',
      contentWidth: null,
      notes: [{ saw: 'Long reads', chose: 'a warm paper look with a serif font' }],
    };
  return { theme: 'classic', contentWidth: null, notes: [] };
}

/** The `:root` values a Blog DNA sets: its theme's, and the column width. */
export function blogDnaValues(dna: BlogDna): RootValues {
  const theme = THEMES.find((item) => item.key === dna.theme) ?? THEMES[0];
  return {
    ...theme?.values,
    '--content-width': dna.contentWidth ?? DEFAULT_CONTENT_WIDTH,
  };
}

/** The design with the Blog DNA's look in its main stylesheet; unchanged when it has no notes. */
export function applyBlogDna(design: DesignWorkspace, dna: BlogDna): DesignWorkspace {
  if (!dna.notes.length) return design;
  const path = stylesheetOf(design.files);
  const css = design.files[path];
  if (css === undefined) return design;
  return {
    ...design,
    files: { ...design.files, [path]: writeRootTokens(css, blogDnaValues(dna)) },
  };
}
