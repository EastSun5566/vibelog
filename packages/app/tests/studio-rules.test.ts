import { describe, expect, it } from 'vitest';
import { cssRules, designChanges } from '../src/studio-client/rules.js';
import { PICK_LIMITS, PICKED_KINDS, readFrameMessage } from '../src/studio-client/protocol.js';
import { PICK_LIMITS as CORE_PICK_LIMITS, PICKED_KINDS as CORE_KINDS } from '@vibelog/core';

const THEME = 'styles/theme.css';
const CSS = `:root {
  --accent: #075985;
  --heading-size: 2rem;
}
/* the page */
body { font-family: var(--font-body); color: var(--text) }
h1, .title:hover > a {
  font-size: var(--heading-size, 2rem); /* var(--ignored) */
}
@media (min-width: 40rem) {
  .post   .meta { margin: 0 }
}
@supports (display: grid) { @media print { a { color: var(--accent) } } }
@keyframes spin { from { opacity: 0 } to { opacity: 1 } }
`;

describe('Studio CSS rules (ADR-039)', () => {
  it('lists every rule with its context, tokens and line', () => {
    const rules = cssRules(THEME, CSS);
    expect(rules.map((rule) => [rule.context, rule.selector, rule.tokens, rule.line])).toEqual([
      ['', ':root', [], 1],
      ['', 'body', ['--font-body', '--text'], 6],
      ['', 'h1, .title:hover > a', ['--heading-size'], 7],
      ['@media (min-width: 40rem)', '.post .meta', [], 11],
      ['@supports (display: grid) @media print', 'a', ['--accent'], 13],
    ]);
  });

  it('tells which rules, tokens and files a change touched', () => {
    const before = { [THEME]: CSS, 'templates/post.liquid': 'a', 'manifest.json': '{}' };
    const after = {
      [THEME]: CSS.replace('--heading-size: 2rem;', '--heading-size: 3rem;')
        .replace('margin: 0 }', 'margin: 1rem }')
        .replace('body { font-family: var(--font-body); color: var(--text) }', '')
        .concat('\n.lead { font-weight: 700 }\n'),
      'templates/post.liquid': 'b',
      'manifest.json': '{}',
    };
    const changes = designChanges(before, after);
    expect(changes.rules.map((item) => [item.change, item.selector, item.context])).toEqual([
      ['changed', '.post .meta', '@media (min-width: 40rem)'],
      ['added', '.lead', ''],
      ['removed', 'body', ''],
    ]);
    expect(changes.tokens).toEqual([
      { path: THEME, name: '--heading-size', before: '2rem', after: '3rem' },
    ]);
    expect(changes.files).toEqual(['templates/post.liquid']);
    // Comments and spacing alone are no change.
    expect(
      designChanges(before, { ...before, [THEME]: CSS.replace('/* the page */', '') }),
    ).toEqual({
      rules: [],
      tokens: [],
      files: [],
    });
  });

  it('keeps the pick limits and kinds equal to the preview runtime in core', () => {
    expect(PICK_LIMITS).toEqual(CORE_PICK_LIMITS);
    expect([...PICKED_KINDS]).toEqual([...CORE_KINDS]);
  });

  it('accepts pick messages from the frame only, within bounds', () => {
    const frame = {};
    const read = (data: unknown, source: unknown = frame, origin = 'null') =>
      readFrameMessage({ source, origin, data }, frame);
    const picked = {
      type: 'vibe:picked',
      target: 'body > main > article > h1',
      kind: 'title',
      label: 'Page title',
      tag: 'h1',
      text: 'Hello\u202e world\n',
    };
    expect(read(picked)).toEqual({ ...picked, text: 'Hello world' });
    expect(read(picked, {})).toBeNull();
    expect(read(picked, frame, 'https://evil.example')).toBeNull();
    expect(read({ ...picked, kind: 'script' })).toBeNull();
    expect(read({ ...picked, tag: 'H1<x>' })).toBeNull();
    expect(read({ ...picked, target: 'x'.repeat(2000) })).toBeNull();
    expect(read({ type: 'vibe:pick-ended' })).toEqual({ type: 'vibe:pick-ended' });
    const matched = { type: 'vibe:matched', id: 3, found: true, direct: [0, 2], inherited: [1] };
    expect(read(matched)).toEqual(matched);
    expect(read({ ...matched, direct: [-1] })).toBeNull();
    expect(read({ ...matched, direct: [1.5] })).toBeNull();
    expect(read({ ...matched, inherited: 'all' })).toBeNull();
    expect(read({ ...matched, found: 'yes' })).toBeNull();
  });
});
