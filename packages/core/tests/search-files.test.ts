import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { waitForSearchFiles } from '../src/publisher/search.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function output() {
  const root = await mkdtemp(join(tmpdir(), 'vibelog-search-'));
  roots.push(root);
  return root;
}
const entry = JSON.stringify({ version: '1.5.2', languages: { en: { hash: 'en_1' } } });

describe('waitForSearchFiles', () => {
  it('waits for an entry Pagefind has not finished writing', async () => {
    const root = await output();
    await writeFile(join(root, 'pagefind-entry.json'), '');
    await writeFile(join(root, 'pagefind.en_1.pf_meta'), 'meta');
    let finished = false;
    const waiting = waitForSearchFiles(root).then(() => {
      finished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(finished).toBe(false);
    await writeFile(join(root, 'pagefind-entry.json'), entry);
    await waiting;
    expect(finished).toBe(true);
  });

  it('gives up when the index never completes', async () => {
    const root = await output();
    await writeFile(join(root, 'pagefind-entry.json'), entry);
    await expect(waitForSearchFiles(root, 100)).rejects.toThrow(
      'Pagefind did not finish writing the search index',
    );
  });
});
