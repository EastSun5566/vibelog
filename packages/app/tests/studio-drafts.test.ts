import { describe, expect, it } from 'vitest';
import { applyFileDelta, draftLines, type ChangeDraft } from '../src/studio-client/drafts.js';

const delta = (
  fields: Partial<Parameters<typeof applyFileDelta>[1]> & { text: string; offset: number },
) =>
  ({
    type: 'file.delta',
    toolCallId: 'call-1',
    change: 0,
    path: 'styles/theme.css',
    op: 'write',
    field: 'content',
    seq: 1,
    ...fields,
  }) as const;

describe('Studio change drafts', () => {
  it('builds each change from its deltas, cutting at the offset', () => {
    let drafts: ChangeDraft[] = [];
    drafts = applyFileDelta(drafts, delta({ offset: 0, text: 'a { color: re' }));
    drafts = applyFileDelta(drafts, delta({ offset: 11, text: 'blue; }' }));
    drafts = applyFileDelta(
      drafts,
      delta({ change: 1, path: 'b.liquid', op: 'replace', field: 'oldText', offset: 0, text: 'x' }),
    );
    expect(drafts).toEqual([
      expect.objectContaining({ path: 'styles/theme.css', content: 'a { color: blue; }' }),
      expect.objectContaining({ key: 'call-1:1', path: 'b.liquid', oldText: 'x' }),
    ]);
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
