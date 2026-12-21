import { beforeAll, describe, expect, it } from 'vitest';
import { loadBundledDesign } from '../src/design/defaults.js';
import { knobValue, readKnobs, writeKnob } from '../src/design/style.js';
import { checkWorkspace, type DesignKnob, type DesignWorkspace } from '../src/design/workspace.js';
import { compileDesign } from '../src/renderer/compile-design.js';
import {
  checkDesignKnobs,
  KNOB_FLOOR,
  KNOB_RANGE,
  KNOB_TOKEN,
  KNOB_UNUSED,
} from '../src/security/design-knobs.js';

const THEME = 'styles/theme.css';
const CSS = `:root {
  --background: #ffffff;
  --text: #1f2328;
  --accent: #075985;
  --font-body: system-ui, sans-serif;
  --heading-size: 2.4rem;
  --base-size: 1.125rem;
  --leading: 1.6;
  --gap: 24px;
}
body { font-size: var(--base-size); line-height: var(--leading); }
h1 { font-size: var(--heading-size); }
main { gap: var(--gap); }
`;
const sheets = (css = CSS) => [{ path: THEME, css }];
const knob = (overrides: Partial<DesignKnob> = {}): DesignKnob => ({
  label: 'Heading size',
  token: '--heading-size',
  min: 1.6,
  max: 3.2,
  step: 0.1,
  unit: 'rem',
  ...overrides,
});
const codes = (knobs: DesignKnob[], css = CSS) =>
  checkDesignKnobs(knobs, sheets(css)).map((item) => `${item.severity}:${item.code}`);

describe('design knobs (ADR-038)', () => {
  let design: DesignWorkspace;
  beforeAll(async () => {
    design = await loadBundledDesign();
  });

  it('accepts knobs over numeric tokens that the CSS uses, within readable ranges', () => {
    expect(
      codes([
        knob(),
        knob({ label: 'Text size', token: '--base-size', min: 1, max: 1.375, step: 0.0625 }),
        knob({ label: 'Line height', token: '--leading', min: 1.3, max: 2, step: 0.05, unit: '' }),
        knob({ label: 'Gap', token: '--gap', min: 8, max: 48, step: 4, unit: 'px' }),
      ]),
    ).toEqual([]);
    expect(checkDesignKnobs(undefined, sheets())).toEqual([]);
  });

  it('refuses bad ranges and steps', () => {
    for (const bad of [
      { min: 3, max: 2 },
      { min: 2, max: 2 },
      { step: 0 },
      { step: -0.1 },
      { min: 1.6, max: 3.2, step: 0.001 },
    ])
      expect(codes([knob(bad)])).toEqual([`error:${KNOB_RANGE}`]);
  });

  it('refuses tokens that are missing, colors, fonts, in another unit or out of range', () => {
    expect(codes([knob({ token: '--missing' })])).toEqual([`error:${KNOB_TOKEN}`]);
    expect(codes([knob({ token: '--accent' })])).toEqual([`error:${KNOB_TOKEN}`]);
    expect(codes([knob({ token: '--font-body' })])).toEqual([`error:${KNOB_TOKEN}`]);
    expect(codes([knob({ unit: 'em' })])).toEqual([`error:${KNOB_TOKEN}`]);
    expect(codes([knob({ min: 2.6 })])).toEqual([`error:${KNOB_TOKEN}`]);
    expect(codes([knob(), knob({ label: 'Again' })])).toEqual([`error:${KNOB_TOKEN}`]);
  });

  it('refuses a knob whose token nothing uses', () => {
    const css = CSS.replace('h1 { font-size: var(--heading-size); }', '');
    expect(codes([knob()], css)).toEqual([`error:${KNOB_UNUSED}`]);
    // A token named in a comment is not a use.
    expect(codes([knob()], `${css}/* var(--heading-size) */`)).toEqual([`error:${KNOB_UNUSED}`]);
  });

  it('keeps every position readable: page text, other text and line heights', () => {
    expect(codes([knob({ token: '--base-size', min: 0.875, max: 1.375, step: 0.0625 })])).toEqual([
      `error:${KNOB_FLOOR}`,
    ]);
    expect(codes([knob({ min: 0.5 })], CSS.replace('2.4rem', '1rem'))).toEqual([
      `error:${KNOB_FLOOR}`,
    ]);
    expect(codes([knob({ token: '--leading', min: 1, max: 2, step: 0.1, unit: '' })])).toEqual([
      `error:${KNOB_FLOOR}`,
    ]);
    const px = CSS.replace('--leading: 1.6;', '--leading: 28px;');
    expect(
      codes([knob({ token: '--leading', min: 20, max: 40, step: 1, unit: 'px' })], px),
    ).toEqual([`error:${KNOB_FLOOR}`]);
    // A font size inside a media query of the page counts as the page's.
    const media = `${CSS}@media (min-width: 60rem) { html { font-size: var(--gap); } }`;
    expect(codes([knob({ token: '--gap', min: 8, max: 48, step: 4, unit: 'px' })], media)).toEqual([
      `error:${KNOB_FLOOR}`,
    ]);
  });

  it('allows four knobs at most, in the manifest schema', () => {
    const manifest = JSON.parse(design.files['manifest.json'] ?? '{}') as Record<string, unknown>;
    const files = (knobs: unknown) => ({
      files: { ...design.files, 'manifest.json': JSON.stringify({ ...manifest, knobs }) },
    });
    expect(checkWorkspace(files([knob(), knob(), knob(), knob(), knob()])).manifest).toBeNull();
    expect(checkWorkspace(files([{ ...knob(), color: 'red' }])).manifest).toBeNull();
    expect(checkWorkspace(files([knob({ token: '--Heading2' })])).manifest).toBeNull();
    expect(checkWorkspace(files([knob()])).manifest?.knobs).toEqual([knob()]);
  });

  it('leaves the default design as it is, and refuses a design with a bad knob', () => {
    expect(compileDesign(design).design).not.toBeNull();
    const manifest = JSON.parse(design.files['manifest.json'] ?? '{}') as Record<string, unknown>;
    const broken = compileDesign({
      files: {
        ...design.files,
        'manifest.json': JSON.stringify({ ...manifest, knobs: [knob({ token: '--radius' })] }),
      },
    });
    expect(broken.design).toBeNull();
    expect(broken.diagnostics.map((item) => item.code)).toContain(KNOB_TOKEN);
    const width = compileDesign({
      files: {
        ...design.files,
        'manifest.json': JSON.stringify({
          ...manifest,
          knobs: [knob({ label: 'Column', token: '--content-width', min: 36, max: 56, step: 1 })],
        }),
      },
    });
    expect(width.diagnostics.filter((item) => item.severity === 'error')).toEqual([]);
  });

  it('reads and moves knobs for the Style panel', () => {
    const manifest = JSON.stringify({
      knobs: [knob(), { label: 'Bad', token: '--x', min: 1, max: 0, step: 1, unit: 'rem' }, 3],
    });
    expect(readKnobs(manifest)).toEqual([knob()]);
    expect(readKnobs('{')).toEqual([]);
    expect(readKnobs(JSON.stringify({ knobs: [knob(), knob({ label: 'Again' })] }))).toEqual([
      knob(),
    ]);
    expect(readKnobs(undefined)).toEqual([]);
    expect(knobValue(CSS, knob())).toBe(2.4);
    expect(knobValue(CSS, knob({ unit: 'px' }))).toBeNull();
    expect(knobValue(CSS, knob({ token: '--missing' }))).toBeNull();
    const moved = writeKnob(CSS, knob(), 2.7300000001);
    expect(moved).toContain('--heading-size: 2.7rem;');
    expect(moved.replace('2.7rem', '2.4rem')).toBe(CSS);
    expect(writeKnob(CSS, knob(), 99)).toContain('--heading-size: 3.2rem;');
    expect(
      writeKnob(CSS, knob({ token: '--leading', min: 1.25, max: 2, step: 0.5, unit: '' }), 1.8),
    ).toContain('--leading: 1.75;');
  });
});
