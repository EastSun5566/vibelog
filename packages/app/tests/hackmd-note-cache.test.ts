import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NOTE_CACHE_FILE, readNoteCache, writeNoteCache } from '../src/hackmd-note-cache.js';
import type { ArtifactStore } from '../src/ports/artifact-store.js';

const entry = {
  version: '2026-11-01T00:00:00Z',
  title: 'One',
  content: 'Body',
  fetchedAt: '2026-11-28T00:00:00Z',
};
const storeWith = (text: string | null) =>
  ({
    readObject: (_id: string, path: string) =>
      Promise.resolve(
        text === null || path !== NOTE_CACHE_FILE
          ? null
          : { body: new Blob([text]).stream(), contentType: 'application/json' },
      ),
  }) as unknown as ArtifactStore;

describe('HackMD note cache', () => {
  const directories: string[] = [];
  afterEach(async () => {
    await Promise.all(directories.map((path) => rm(path, { recursive: true, force: true })));
  });

  it('round-trips the cache written next to a source snapshot', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'note-cache-'));
    directories.push(directory);
    await writeNoteCache(directory, 'Writer', { one: entry });
    const text = await readFile(join(directory, NOTE_CACHE_FILE), 'utf8');
    // HackMD names are case-insensitive, so a differently cased name still matches.
    expect(await readNoteCache(storeWith(text), 'source', 'writer')).toEqual({ one: entry });
  });

  it('treats anything doubtful as no cache', async () => {
    const valid = (username: string, notes: unknown) =>
      JSON.stringify({ version: 1, username, notes });
    expect(await readNoteCache(storeWith(null), 'source', 'writer')).toEqual({});
    expect(await readNoteCache(storeWith('not json'), 'source', 'writer')).toEqual({});
    expect(
      await readNoteCache(storeWith(valid('someone-else', { one: entry })), 'source', 'writer'),
    ).toEqual({});
    expect(await readNoteCache(storeWith(valid('writer', { one: entry })), null, 'writer')).toEqual(
      {},
    );
    // A damaged entry is dropped; the rest of the cache still counts.
    expect(
      await readNoteCache(
        storeWith(valid('writer', { one: entry, two: { title: 'Two' } })),
        'source',
        'writer',
      ),
    ).toEqual({ one: entry });
  });
});
