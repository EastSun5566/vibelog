import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HackMdNoteCache } from '@vibelog/core';
import type { ArtifactStore } from './ports/artifact-store.js';
import { previewNameKey } from './profile-preview.js';

/**
 * The note bodies of the last sync, kept next to the source snapshot so the next sync downloads
 * only notes HackMD reports as edited. Builds never read it, and any doubt means a full download.
 */
export const NOTE_CACHE_FILE = 'hackmd-cache.json';
/** The fingerprint of HackMD's list at the last sync: small, so a check does not read the bodies. */
export const NOTE_LIST_FILE = 'hackmd-list.txt';

const isEntry = (value: unknown): value is HackMdNoteCache[string] => {
  const entry = value as Record<string, unknown> | null;
  return (
    typeof entry === 'object' &&
    entry !== null &&
    ['version', 'title', 'content', 'fetchedAt'].every((key) => typeof entry[key] === 'string')
  );
};

export async function readNoteCache(
  store: ArtifactStore,
  artifactId: string | null | undefined,
  hackmdUsername: string,
): Promise<HackMdNoteCache> {
  if (!artifactId) return {};
  try {
    const object = await store.readObject(artifactId, NOTE_CACHE_FILE);
    if (!object) return {};
    const value = (await new Response(object.body).json()) as {
      version?: unknown;
      username?: unknown;
      notes?: unknown;
    };
    if (
      value.version !== 1 ||
      typeof value.username !== 'string' ||
      previewNameKey(value.username) !== previewNameKey(hackmdUsername) ||
      typeof value.notes !== 'object' ||
      value.notes === null
    )
      return {};
    return Object.fromEntries(Object.entries(value.notes).filter(([, entry]) => isEntry(entry)));
  } catch {
    return {};
  }
}

export async function writeNoteCache(
  directory: string,
  hackmdUsername: string,
  notes: HackMdNoteCache,
): Promise<void> {
  await writeFile(
    join(directory, NOTE_CACHE_FILE),
    JSON.stringify({ version: 1, username: hackmdUsername, notes }),
    { mode: 0o600 },
  );
}

/** Null when the sync did not keep one, as before there were checks: the next check syncs once. */
export async function readNoteList(
  store: ArtifactStore,
  artifactId: string,
): Promise<string | null> {
  const object = await store.readObject(artifactId, NOTE_LIST_FILE);
  return object ? (await new Response(object.body).text()).trim() : null;
}

export async function writeNoteList(directory: string, fingerprint: string): Promise<void> {
  await writeFile(join(directory, NOTE_LIST_FILE), fingerprint, { mode: 0o600 });
}
