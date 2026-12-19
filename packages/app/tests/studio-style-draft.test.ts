import { describe, expect, it } from 'vitest';
import type { ChangeDraft } from '../src/studio-client/drafts.js';
import {
  completeRules,
  draftStylesheets,
  MAX_STYLE_DRAFT_LENGTH,
} from '../src/studio-client/style-draft.js';

describe('completeRules', () => {
  it.each([
    ['a{color:red}b{color:bl', 'a{color:red}'],
    ['@media (min-width:1px){a{color:red}b{', ''],
    ['@media (min-width:1px){a{color:red}}b{', '@media (min-width:1px){a{color:red}}'],
    ['a{content:"}"}b{content:"}', 'a{content:"}"}'],
    ["a{content:'\\'}'}", "a{content:'\\'}'}"],
    ['a{color:red}/* } */b{', 'a{color:red}/* } */'.slice(0, 'a{color:red}'.length)],
    ['a{color:red}/* unfinished }', 'a{color:red}'],
    ['--accent: #2563eb;', '--accent: #2563eb;'],
    ['--accent: #25', ''],
    ['color: red; }\n.x{', 'color: red; }'],
    ['', ''],
  ])('%j → %j', (css, expected) => {
    expect(completeRules(css)).toBe(expected);
  });
});

const MANIFEST = JSON.stringify({ styles: ['styles/theme.css', 'styles/extra.css'] });
const FILES = {
  'manifest.json': MANIFEST,
  'styles/theme.css': ':root {\n  --accent: #c2410c;\n}\nbody { color: black; }\n',
  'styles/extra.css': '.x { color: red; }\n',
  'templates/layout.liquid': '<main></main>',
};
const draft = (fields: Partial<ChangeDraft> & Pick<ChangeDraft, 'path' | 'op'>): ChangeDraft => ({
  key: `${fields.path}:${fields.op}`,
  toolCallId: 'call',
  ...fields,
});

describe('draftStylesheets', () => {
  it('uses the complete rules of a stylesheet being written', () => {
    const css = draftStylesheets(
      [draft({ path: 'styles/theme.css', op: 'write', content: 'body{background:#f6f1e7}h1{fo' })],
      FILES,
    );
    expect(css).toBe('body{background:#f6f1e7}');
  });

  it('applies a replacement whose old text is found once, with the new text written so far', () => {
    const replace = (oldText: string, newText?: string) =>
      draftStylesheets(
        [draft({ path: 'styles/theme.css', op: 'replace', oldText, newText })],
        FILES,
      );
    const theme = FILES['styles/theme.css'].trimEnd();
    expect(replace('--accent: #c2410c;', '--accent: #2563eb;')).toBe(
      theme.replace('#c2410c', '#2563eb'),
    );
    // The new text is cut to its complete part; the old text goes.
    expect(replace('--accent: #c2410c;', '--accent: #25')).toBe(
      theme.replace('--accent: #c2410c;', ''),
    );
    // Part of a value is swapped as written.
    expect(replace('#c2410c', '#2563eb')).toBe(theme.replace('#c2410c', '#2563eb'));
    // Not started, not found, or found twice: nothing to show.
    expect(replace('--accent: #c2410c;')).toBe('');
    expect(replace('--nothing: 1;', 'x')).toBe('');
    expect(replace(': ', 'x')).toBe('');
  });

  it('applies several changes to a file in order, in the manifest’s order', () => {
    const css = draftStylesheets(
      [
        draft({ path: 'styles/extra.css', op: 'write', content: '.y{color:blue}' }),
        draft({ path: 'styles/theme.css', op: 'write', content: 'a{color:red}' }),
        draft({
          path: 'styles/theme.css',
          op: 'replace',
          oldText: 'red',
          newText: 'green',
          key: 'second',
        }),
      ],
      FILES,
    );
    expect(css).toBe('a{color:green}\n.y{color:blue}');
  });

  it('ignores templates, unknown files and oversized drafts', () => {
    expect(
      draftStylesheets(
        [
          draft({ path: 'templates/layout.liquid', op: 'write', content: '<p>' }),
          draft({ path: 'styles/new.css', op: 'write', content: 'a{color:red}' }),
        ],
        FILES,
      ),
    ).toBe('');
    const huge = `a{content:"${'x'.repeat(MAX_STYLE_DRAFT_LENGTH)}"}`;
    expect(
      draftStylesheets([draft({ path: 'styles/theme.css', op: 'write', content: huge })], FILES),
    ).toBe('');
    expect(
      draftStylesheets([draft({ path: 'styles/theme.css', op: 'write', content: 'a{}' })], {
        ...FILES,
        'manifest.json': '{',
      }),
    ).toBe('');
  });
});
