import { readFileSync } from 'node:fs';
import { readability, readabilityKey, readabilityReport } from '@vibelog/core';
import { describe, expect, it } from 'vitest';
import {
  applyFixes,
  issueDetail,
  issueKey,
  issueLabel,
  readabilityOutcome,
} from '../src/studio-client/Readability.js';
import { readStyle, tokenContrast, writeStyle } from '../src/studio-client/style.js';

const THEME = 'styles/theme.css';
const defaultCss = readFileSync(
  new URL('../../core/defaults/default/styles/theme.css', import.meta.url),
  'utf8',
);
const report = (css: string, language = 'zh-TW') => readability([{ path: THEME, css }], language);

describe('Studio readability (ADR-040)', () => {
  it('fixes contrast, line length and the CJK font in one stroke, and only once', () => {
    const bad = writeStyle(defaultCss, {
      '--muted': '#a8b0b8',
      '--content-width': '72rem',
      '--font-body': 'Georgia, serif',
    });
    const issues = report(bad);
    expect(issues.map((issue) => issue.code).sort()).toEqual([
      'readability.cjk-font',
      'readability.contrast',
      'readability.contrast',
      'readability.line-length',
    ]);
    const fixed = applyFixes(bad, issues);
    expect(report(fixed)).toEqual([]);
    expect(tokenContrast(fixed, '--muted', '--background')).toBeGreaterThanOrEqual(4.5);
    expect(tokenContrast(fixed, '--muted', '--surface')).toBeGreaterThanOrEqual(4.5);
    // The CJK families go in once, before the generic family.
    expect(readStyle(fixed)?.values['--font-body']).toBe(
      'Georgia, "Noto Serif TC", "Songti TC", serif',
    );
    expect(applyFixes(fixed, report(fixed))).toBe(fixed);
    // Everything else in the stylesheet is kept.
    expect(fixed.replace(/:root\s*\{[^}]*\}/u, '')).toBe(bad.replace(/:root\s*\{[^}]*\}/u, ''));
  });

  it('says what each issue is about and what it needs', () => {
    const css = `${writeStyle(defaultCss, { '--muted': '#b0b0b0' })}\n.tiny { font-size: 10px; }\nbody { line-height: 1.3; }`;
    const lines = report(css, 'en').map((issue) => `${issueLabel(issue)}: ${issueDetail(issue)}`);
    expect(lines).toEqual([
      'Secondary text on the background: 2.2:1, needs 4.5:1',
      'Secondary text on raised areas: 2.0:1, needs 4.5:1',
      'Text size in .tiny: 10px, needs at least 12px',
      'Line spacing in body: 1.3, needs at least 1.5',
    ]);
    // Contrast and the other numbers name one issue each, whatever their value.
    const keys = new Set(report(css, 'en').map(issueKey));
    expect(keys.size).toBe(4);
  });

  it('names issues as core does, and calls an issue fixed only when it is still measured', () => {
    const low = writeStyle(defaultCss, { '--muted': '#b0b0b0', '--accent': '#eeeeee' });
    const before = report(low, 'en');
    for (const issue of before) expect(issueKey(issue)).toBe(readabilityKey(issue));
    // The muted color now reads well; the accent became a value only a browser can work out.
    const after = writeStyle(low, {
      '--muted': '#59636e',
      '--accent': 'color-mix(in srgb, #eeeeee, black)',
    });
    const outcome = readabilityOutcome(
      before,
      readabilityReport([{ path: THEME, css: after }], 'en'),
    );
    expect(outcome.fixed.map((issue) => issue.token)).toEqual(['--muted', '--muted']);
    expect(outcome.unmeasured.map((issue) => issue.token)).toEqual(['--accent', '--accent']);
  });

  it('still recognises the Mono typeface saved before it gained CJK families', () => {
    const old = writeStyle(defaultCss, {
      'color-scheme': 'dark',
      '--background': '#0f1411',
      '--surface': '#171f1a',
      '--text': '#d7e4da',
      '--muted': '#8aa093',
      '--border': '#2a352e',
      '--accent': '#5fd68a',
      '--font-body': 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    });
    expect(readStyle(old)).toMatchObject({ font: 'mono', theme: 'terminal' });
  });
});
