import { describe, expect, it } from 'vitest';
import { formatPatch, parsePatch } from '../src/agent/patch.js';

const PATCH = `*** write styles/theme.css
:root { --bg: #f6f1e7; }
body { margin: 0; }
*** replace templates/home.liquid
*** old
<main>
  <h1>
*** new
<main class="journal">
  <h1 class="title">
*** delete styles/old.css
`;

describe('the patch form of apply_changes', () => {
  it('reads writes, replaces and deletes', () => {
    const parsed = parsePatch(PATCH);
    expect(parsed).toEqual({
      ok: true,
      changes: [
        {
          change: {
            type: 'write',
            path: 'styles/theme.css',
            content: ':root { --bg: #f6f1e7; }\nbody { margin: 0; }\n',
          },
          done: true,
        },
        {
          change: {
            type: 'replace',
            path: 'templates/home.liquid',
            oldText: '<main>\n  <h1>',
            newText: '<main class="journal">\n  <h1 class="title">',
          },
          done: true,
        },
        { change: { type: 'delete', path: 'styles/old.css' }, done: true },
      ],
    });
  });

  it('reads a patch being written: whole markers only, text so far', () => {
    const cut = PATCH.indexOf('body { mar') + 'body { mar'.length;
    expect(parsePatch(PATCH.slice(0, cut), { partial: true })).toEqual({
      ok: true,
      changes: [
        {
          change: {
            type: 'write',
            path: 'styles/theme.css',
            content: ':root { --bg: #f6f1e7; }\nbody { mar\n',
          },
          done: false,
        },
      ],
    });
    // A marker still being written is content so far, not a new file.
    const half = PATCH.slice(0, PATCH.indexOf('*** replace') + '*** repl'.length);
    const parsed = parsePatch(half, { partial: true });
    expect(parsed.ok && parsed.changes.map((item) => item.change.path)).toEqual([
      'styles/theme.css',
    ]);
    // A replace with its old text only, so far.
    const old = PATCH.slice(0, PATCH.indexOf('*** new'));
    const sides = parsePatch(old, { partial: true });
    expect(sides.ok && sides.changes.at(-1)?.change).toEqual({
      type: 'replace',
      path: 'templates/home.liquid',
      oldText: '<main>\n  <h1>',
      newText: '',
    });
  });

  it('says what is wrong with a patch it cannot read', () => {
    expect(parsePatch('body {}\n')).toEqual({
      ok: false,
      error: 'line 1: expected "*** write <path>" or similar',
    });
    expect(parsePatch('*** replace a.css\nbody {}\n')).toMatchObject({ ok: false });
    expect(parsePatch('*** replace a.css\n*** old\nx\n')).toEqual({
      ok: false,
      error: 'line 1: replace a.css needs "*** new"',
    });
    expect(parsePatch('*** delete a.css\nstray\n')).toMatchObject({ ok: false });
    expect(parsePatch('\n')).toEqual({ ok: false, error: 'the patch has no changes' });
  });

  it('reads markers that end in spaces or a carriage return, and keeps content as written', () => {
    const parsed = parsePatch(
      '*** write a.css \r\nbody {}\r\n*** replace b.css\t\n*** old\r\nx\n*** new  \ny\n',
    );
    expect(parsed.ok && parsed.changes.map((item) => item.change)).toEqual([
      { type: 'write', path: 'a.css', content: 'body {}\r\n' },
      { type: 'replace', path: 'b.css', oldText: 'x', newText: 'y' },
    ]);
  });
  it('writes changes that it reads back', () => {
    const changes = [
      { type: 'write', path: 'styles/theme.css', content: 'body {}\n\n' },
      { type: 'replace', path: 'a.liquid', oldText: '<p>\n', newText: '' },
      { type: 'delete', path: 'b.css' },
    ] as const;
    const parsed = parsePatch(formatPatch(changes));
    expect(parsed.ok && parsed.changes.map((item) => item.change)).toEqual(changes);
    // A written file always ends with a newline.
    const bare = parsePatch(formatPatch([{ type: 'write', path: 'c.css', content: 'a {}' }]));
    expect(bare.ok && bare.changes[0]?.change).toEqual({
      type: 'write',
      path: 'c.css',
      content: 'a {}\n',
    });
  });
});
