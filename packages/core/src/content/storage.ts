import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { z } from 'zod';
import { hashJson } from '../shared/hash.js';
import type { ContentSnapshot, Post } from './types.js';

/**
 * Text objects under relative paths: one S3 artifact, a local directory, or memory. A content
 * snapshot is written once and never changed, so the store needs no updates or deletes.
 */
export interface ObjectStore {
  put(path: string, body: string, contentType: string): Promise<void>;
  /** The object's text, or null when it does not exist. */
  get(path: string): Promise<string | null>;
}

/** Written last: a snapshot exists once its manifest does. */
export const SNAPSHOT_MANIFEST_PATH = 'snapshot.json';

const headingSchema = z.object({ depth: z.number().int(), slug: z.string(), text: z.string() });
const tagSchema = z.object({ name: z.string(), slug: z.string() });
const postEntrySchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  publishedAt: z.string(),
  updatedAt: z.string().nullable(),
  tags: z.array(tagSchema),
  headings: z.array(headingSchema),
  readingTimeMinutes: z.number(),
  path: z.string(),
  /** Object holding `markdown`, `html` and `text`, named by the hash of its JSON. */
  body: z.string().regex(/^posts\/[0-9a-f]{64}\.json$/u),
});
const manifestSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^[0-9a-f]{64}$/u),
  createdAt: z.string(),
  site: z.object({ title: z.string(), description: z.string(), language: z.string() }),
  author: z.object({ name: z.string(), bio: z.string() }),
  tags: z.array(tagSchema),
  syntaxCss: z.string(),
  posts: z.array(postEntrySchema),
});
const postBodySchema = z.object({ markdown: z.string(), html: z.string(), text: z.string() });

/**
 * Everything about a snapshot except post bodies: enough for route manifests, archives, the
 * design agent's content profile and post summaries, without loading every article.
 */
export type ContentManifest = z.infer<typeof manifestSchema>;
export type ContentManifestPost = ContentManifest['posts'][number];

export class ContentStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContentStorageError';
  }
}

function postBody(post: Post): { markdown: string; html: string; text: string } {
  return { markdown: post.markdown, html: post.html, text: post.text };
}

/** The part of a snapshot its id is the hash of. */
function snapshotBody(snapshot: Omit<ContentSnapshot, 'id' | 'createdAt'>) {
  return {
    schemaVersion: snapshot.schemaVersion,
    site: snapshot.site,
    author: snapshot.author,
    posts: snapshot.posts,
    tags: snapshot.tags,
    syntaxCss: snapshot.syntaxCss,
  };
}

/**
 * Writes a snapshot as one object per post body plus a manifest, written last. Post bodies are
 * named by their hash, so writing a snapshot twice, or two snapshots that share posts into one
 * store, stores each body once.
 */
export async function writeContentSnapshot(
  store: ObjectStore,
  snapshot: ContentSnapshot,
): Promise<ContentManifest> {
  if (hashJson(snapshotBody(snapshot)) !== snapshot.id)
    throw new ContentStorageError('The snapshot does not match its id');
  const posts: ContentManifestPost[] = [];
  const written = new Set<string>();
  for (const post of snapshot.posts) {
    const body = postBody(post);
    const path = `posts/${hashJson(body)}.json`;
    if (!written.has(path)) {
      await store.put(path, JSON.stringify(body), 'application/json');
      written.add(path);
    }
    posts.push({
      id: post.id,
      slug: post.slug,
      title: post.title,
      description: post.description,
      publishedAt: post.publishedAt,
      updatedAt: post.updatedAt,
      tags: post.tags,
      headings: post.headings,
      readingTimeMinutes: post.readingTimeMinutes,
      path: post.path,
      body: path,
    });
  }
  const manifest: ContentManifest = {
    schemaVersion: snapshot.schemaVersion,
    id: snapshot.id,
    createdAt: snapshot.createdAt,
    site: snapshot.site,
    author: snapshot.author,
    tags: snapshot.tags,
    syntaxCss: snapshot.syntaxCss,
    posts,
  };
  await store.put(SNAPSHOT_MANIFEST_PATH, JSON.stringify(manifest), 'application/json');
  return manifest;
}

function parseJson(text: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ContentStorageError(`${path} is not valid JSON`);
  }
}

async function readJson(store: ObjectStore, path: string): Promise<unknown> {
  const text = await store.get(path);
  if (text === null) throw new ContentStorageError(`${path} is missing`);
  return parseJson(text, path);
}

/** Reads only the manifest, or null when no snapshot was written to the store. */
export async function readContentManifest(store: ObjectStore): Promise<ContentManifest | null> {
  const text = await store.get(SNAPSHOT_MANIFEST_PATH);
  if (text === null) return null;
  const parsed = manifestSchema.safeParse(parseJson(text, SNAPSHOT_MANIFEST_PATH));
  if (!parsed.success) throw new ContentStorageError('The snapshot manifest is invalid');
  return parsed.data;
}

/**
 * Reads a whole snapshot back. Every post body is checked against the hash in its name, and the
 * snapshot against its id, so a damaged or tampered store is an error, never trusted HTML.
 */
export async function readContentSnapshot(store: ObjectStore): Promise<ContentSnapshot | null> {
  const manifest = await readContentManifest(store);
  if (!manifest) return null;
  const bodies = new Map<string, z.infer<typeof postBodySchema>>();
  const posts: Post[] = [];
  for (const { body: path, ...entry } of manifest.posts) {
    let body = bodies.get(path);
    if (!body) {
      const parsed = postBodySchema.safeParse(await readJson(store, path));
      if (!parsed.success) throw new ContentStorageError(`${path} is invalid`);
      if (`posts/${hashJson(parsed.data)}.json` !== path)
        throw new ContentStorageError(`${path} does not match its hash`);
      body = parsed.data;
      bodies.set(path, body);
    }
    posts.push({ ...entry, ...body });
  }
  const snapshot: ContentSnapshot = {
    schemaVersion: manifest.schemaVersion,
    id: manifest.id,
    site: manifest.site,
    author: manifest.author,
    posts,
    tags: manifest.tags,
    syntaxCss: manifest.syntaxCss,
    createdAt: manifest.createdAt,
  };
  if (hashJson(snapshotBody(snapshot)) !== manifest.id)
    throw new ContentStorageError('The snapshot does not match its id');
  return snapshot;
}

/** An object store in memory, for tests and previews of unsaved content. */
export function createMemoryObjectStore(): ObjectStore & { paths(): string[] } {
  const objects = new Map<string, string>();
  return {
    put(path, body) {
      objects.set(path, body);
      return Promise.resolve();
    },
    get(path) {
      return Promise.resolve(objects.get(path) ?? null);
    },
    paths: () => [...objects.keys()].sort(),
  };
}

const OBJECT_PATH = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u;

/**
 * An object store in a local directory, for development and tests. Paths are checked, so an
 * object can never be written or read outside `root`. Writes are atomic (temp file, rename).
 */
export function createDirectoryObjectStore(root: string): ObjectStore {
  const base = resolve(root);
  const locate = (path: string): string => {
    if (!OBJECT_PATH.test(path) || path.split('/').some((part) => part === '..' || part === '.'))
      throw new ContentStorageError(`Invalid object path: ${path}`);
    const full = resolve(base, path);
    if (!full.startsWith(`${base}${sep}`))
      throw new ContentStorageError(`Invalid object path: ${path}`);
    return full;
  };
  return {
    async put(path, body) {
      const full = locate(path);
      await mkdir(dirname(full), { recursive: true });
      const temporary = `${full}.${randomUUID()}.tmp`;
      await writeFile(temporary, body, 'utf8');
      await rename(temporary, full);
    },
    async get(path) {
      try {
        return await readFile(locate(path), 'utf8');
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw cause;
      }
    },
  };
}
