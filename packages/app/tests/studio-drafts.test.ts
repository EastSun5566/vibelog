import { describe, expect, it } from 'vitest';
import { applyFileDelta, draftLines, type ChangeDraft } from '../src/studio-client/drafts.js';

type Event = Parameters<typeof applyFileDelta>[1];
type Piece = Event['pieces'][number];

const piece = (fields: Partial<Piece> & { text: string; offset: number }): Piece => ({
  change: 0,
  path: 'styles/theme.css',
  op: 'write',
  field: 'content',
  ...fields,
});
const delta = (...pieces: Piece[]): Event => ({
  type: 'file.delta',
  toolCallId: 'call-1',
  pieces,
  seq: 1,
});

describe('Studio change drafts', () => {
  it('builds each change from its pieces, cutting at the offset', () => {
    let drafts: ChangeDraft[] = [];
    drafts = applyFileDelta(drafts, delta(piece({ offset: 0, text: 'a { color: re' })));
    // One event can carry several changes of the same call.
    drafts = applyFileDelta(
      drafts,
      delta(
        piece({ offset: 11, text: 'blue; }' }),
        piece({
          change: 1,
          path: 'b.liquid',
          op: 'replace',
          field: 'oldText',
          offset: 0,
          text: 'x',
        }),
      ),
    );
    expect(drafts).toEqual([
      expect.objectContaining({ path: 'styles/theme.css', content: 'a { color: blue; }' }),
      expect.objectContaining({ key: 'call-1:1', path: 'b.liquid', oldText: 'x' }),
    ]);
  });

  it('skips a file.delta in the shape written before pieces', () => {
    const old = { type: 'file.delta', toolCallId: 'c', change: 0, path: 'a.css', seq: 1 };
    const drafts: ChangeDraft[] = [];
    expect(applyFileDelta(drafts, old as unknown as Event)).toBe(drafts);
  });

  it('does not show old lines the AI has not reached yet as removed', () => {
    const files = { 'styles/theme.css': 'body {\n  color: black;\n}\nh1 { margin: 0; }\n' };
    const draft: ChangeDraft = {
      key: 'k',
      toolCallId: 'call-1',
      path: 'styles/theme.css',
      op: 'write',
      content: 'body {\n  color: navy;\n',
    };
    // `color: black` may still come: nothing after it has been written.
    expect(draftLines(draft, files)).toEqual([
      { kind: 'context', text: 'body {' },
      { kind: 'added', text: '  color: navy;' },
    ]);
    // Once the AI writes past it, it was replaced.
    expect(draftLines({ ...draft, content: 'body {\n  color: navy;\n}\n' }, files)).toEqual([
      { kind: 'context', text: 'body {' },
      { kind: 'added', text: '  color: navy;' },
      { kind: 'removed', text: '  color: black;' },
      { kind: 'context', text: '}' },
    ]);
    // A new file is all additions; a replace shows both sides.
    expect(draftLines({ ...draft, path: 'new.css' }, files)).toEqual([
      { kind: 'added', text: 'body {' },
      { kind: 'added', text: '  color: navy;' },
    ]);
    expect(
      draftLines({ ...draft, op: 'replace', oldText: 'a', newText: 'b\nc', content: '' }, files),
    ).toEqual([
      { kind: 'removed', text: 'a' },
      { kind: 'added', text: 'b' },
      { kind: 'added', text: 'c' },
    ]);
  });
});
