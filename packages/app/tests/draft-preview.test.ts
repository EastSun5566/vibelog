import { PreviewError, type PreviewSessionView } from '@vibelog/core';
import { describe, expect, it } from 'vitest';
import { createDraftPreviews } from '../src/draft-preview.js';

const blog = { id: 'blog', userId: 'writer' };
const draft = { contentSnapshotId: 'content', designRevisionId: 'design' };

describe('the dashboard picture of the draft', () => {
  it('reuses a session until the draft changes or the session gets old', async () => {
    let opened = 0;
    let time = 0;
    const preview = createDraftPreviews(
      {
        open: () => {
          opened += 1;
          return Promise.resolve({
            token: `token-${String(opened)}`,
            session: { sequence: 0 } as PreviewSessionView,
          });
        },
      },
      () => time,
    );
    expect(await preview(blog, draft)).toBe('/s/token-1/0/');
    expect(await preview(blog, draft)).toBe('/s/token-1/0/');
    expect(await preview(blog, { ...draft, designRevisionId: 'next' })).toBe('/s/token-2/0/');
    expect(await preview({ ...blog, id: 'other' }, draft)).toBe('/s/token-3/0/');
    time = 61 * 60 * 1000;
    expect(await preview({ ...blog, id: 'other' }, draft)).toBe('/s/token-4/0/');
  });

  it('has no picture when the draft cannot be opened, and hides no other error', async () => {
    const failing = (error: Error) =>
      createDraftPreviews({ open: () => Promise.reject(error) })(blog, draft);
    expect(await failing(new PreviewError('draft-changed', 'x'))).toBeNull();
    await expect(failing(new Error('database'))).rejects.toThrow('database');
  });
});
