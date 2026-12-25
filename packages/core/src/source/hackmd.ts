import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { z } from 'zod';

import { sanitizeMarkdown } from '../content/sanitize.js';
import { slugify } from './slug.js';
import { ContentSourceName, type ContentSource, type SourcePost } from './types.js';

/** A note's body without a first heading that only repeats its title. */
function removeFirstH1IfMatchesTitle(markdown: string, title?: string) {
  if (!title) return markdown;
  const h1Regex = /^#\s+(.+)$/m;
  const match = h1Regex.exec(markdown);
  if (match?.[1] === title) return markdown.replace(h1Regex, '').replace(/^\n+/, '');
  return markdown;
}

const BASE_URL = 'https://hackmd.io';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 3;
const DOWNLOAD_CONCURRENCY = 8;
const MAX_PUBLIC_POSTS = 1000;
const MAX_ARTICLE_BYTES = 2 * 1024 * 1024;
const MAX_SYNC_BYTES = 32 * 1024 * 1024;
const MAX_PROFILE_BYTES = 256 * 1024;
const MAX_OVERVIEW_BYTES = 8 * 1024 * 1024;
const MAX_RETRY_DELAY_MS = 5_000;
const RETRY_DELAYS_MS = [250, 1_000] as const;
const HACKMD_SOURCE_ERROR = Symbol.for('@vibelog/core/HackMdSourceError');

export type HackMdSourceErrorCode =
  | 'profile_not_found'
  | 'article_not_found'
  | 'rate_limited'
  | 'temporarily_unavailable'
  | 'request_timeout'
  | 'request_rejected'
  | 'invalid_response'
  | 'incomplete_overview'
  | 'metadata_too_large'
  | 'article_too_large'
  | 'sync_too_large'
  | 'no_public_articles';

export class HackMdSourceError extends Error {
  readonly [HACKMD_SOURCE_ERROR] = true;
  constructor(
    readonly code: HackMdSourceErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'HackMdSourceError';
  }
}

export function isHackMdSourceError(error: unknown): error is HackMdSourceError {
  return (
    error instanceof Error &&
    (error as Error & { [HACKMD_SOURCE_ERROR]?: unknown })[HACKMD_SOURCE_ERROR] === true
  );
}

const noteSchema = z
  .object({
    id: z.string().min(1),
    title: z.string(),
    content: z
      .string()
      .nullish()
      .transform((value) => {
        const trimmed = value?.trim();
        return trimmed === '' ? undefined : trimmed;
      }),
    tags: z
      .array(z.string())
      .nullish()
      .transform((value) => value ?? []),
    lastchangeAt: z
      .string()
      .nullish()
      .transform((value) => value ?? ''),
    publishType: z.string(),
    publishedAt: z
      .string()
      .nullish()
      .transform((value) => value ?? ''),
    permalink: z
      .string()
      .nullish()
      .transform((value) => value ?? undefined),
    shortId: z
      .string()
      .nullish()
      .transform((value) => value ?? undefined),
  })
  .loose();
const overviewSchema = z
  .object({
    notes: z.array(noteSchema),
    meta: z
      .object({
        page: z.number().int().min(1).optional(),
        total: z.number().int().nonnegative().optional(),
        totalPages: z.number().int().nonnegative().optional(),
      })
      .loose()
      .optional(),
  })
  .loose();
const personSchema = z
  .object({
    displayName: z.string().nullish(),
    biography: z.string().nullish(),
  })
  .loose();
const teamSchema = z
  .object({
    name: z.string().nullish(),
    description: z.string().nullish(),
  })
  .loose();
const profileSchema = z
  .object({
    user: personSchema.nullish(),
    team: teamSchema.nullish(),
  })
  .loose()
  .refine((value) => Boolean(value.user ?? value.team));

type RequestResource = 'profile' | 'overview' | 'article';
interface LimitedText {
  text: string;
  bytes: number;
}
/**
 * Bodies from an earlier sync, by note id. A note whose HackMD edit time and title still match
 * reuses its body instead of being downloaded again; `fetchedAt` bounds how long that lasts.
 */
export type HackMdNoteCache = Record<
  string,
  { version: string; title: string; content: string; fetchedAt: string }
>;
/** Cached bodies older than this are downloaded again, in case HackMD missed an edit time. */
const NOTE_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Bump when the processing of a downloaded body changes (sanitizing, title removal), so bodies
 * processed by older code are downloaded again on the next sync.
 */
const NOTE_PROCESSING_VERSION = 1;
const cacheVersion = (lastchangeAt: string) => `${String(NOTE_PROCESSING_VERSION)}:${lastchangeAt}`;

interface PreparedNote {
  id: string;
  /** HackMD's last edit time, used as the cache version. */
  version: string;
  title: string;
  slug: string;
  date: string;
  tags: string[];
  description?: string;
  updatedAt?: string;
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('HackMD request cancelled');
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function statusError(status: number, resource: RequestResource): HackMdSourceError {
  if (status === 404) {
    const code = resource === 'article' ? 'article_not_found' : 'profile_not_found';
    return new HackMdSourceError(
      code,
      resource === 'article'
        ? 'A HackMD article is no longer available'
        : 'HackMD profile not found',
    );
  }
  if (status === 429) return new HackMdSourceError('rate_limited', 'HackMD rate limit exceeded');
  if (status === 408 || status === 425 || status >= 500)
    return new HackMdSourceError('temporarily_unavailable', 'HackMD is temporarily unavailable');
  return new HackMdSourceError(
    'request_rejected',
    `HackMD rejected the request with status ${String(status)}`,
  );
}

function retryDelay(response: Response | null, attempt: number): number {
  const value = response?.headers.get('retry-after')?.trim();
  if (value) {
    const seconds = /^\d+(?:\.\d+)?$/u.test(value) ? Number(value) * 1_000 : Number.NaN;
    const dateDelay = Number.isNaN(seconds) ? Date.parse(value) - Date.now() : Number.NaN;
    const parsed = Number.isNaN(seconds) ? dateDelay : seconds;
    if (Number.isFinite(parsed))
      return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, Math.ceil(parsed)));
  }
  return RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)] ?? RETRY_DELAYS_MS[0];
}

async function waitForRetry(delay: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw abortError(signal);
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      finish();
      reject(abortError(signal));
    };
    const timeout = setTimeout(() => {
      finish();
      resolve();
    }, delay);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function sizeError(resource: RequestResource): HackMdSourceError {
  return resource === 'article'
    ? new HackMdSourceError('article_too_large', 'A HackMD article exceeds the 2 MiB limit')
    : new HackMdSourceError(
        'metadata_too_large',
        'HackMD metadata response exceeds its size limit',
      );
}

async function readLimitedText(
  response: Response,
  maxBytes: number,
  resource: RequestResource,
): Promise<LimitedText> {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength && /^\d+$/u.test(declaredLength) && Number(declaredLength) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw sizeError(resource);
  }
  if (!response.body) return { text: '', bytes: 0 };

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw sizeError(resource);
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    return { text, bytes };
  } finally {
    reader.releaseLock();
  }
}

async function requestText(
  url: string,
  resource: RequestResource,
  maxBytes: number,
  signal: AbortSignal,
): Promise<LimitedText> {
  let lastError: HackMdSourceError | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (signal.aborted) throw abortError(signal);
    const timeoutController = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      timeoutController.abort(new DOMException('HackMD request timed out', 'TimeoutError'));
    }, REQUEST_TIMEOUT_MS);
    const attemptSignal = AbortSignal.any([signal, timeoutController.signal]);
    let response: Response | null = null;
    try {
      response = await fetch(url, { signal: attemptSignal });
      if (!response.ok) {
        const error = statusError(response.status, resource);
        if (!retryableStatus(response.status) || attempt === MAX_ATTEMPTS) throw error;
        lastError = error;
        await response.body?.cancel().catch(() => undefined);
      } else {
        try {
          return await readLimitedText(response, maxBytes, resource);
        } catch (error) {
          if (error instanceof HackMdSourceError) throw error;
          if (signal.aborted) throw abortError(signal);
          const controlled = new HackMdSourceError(
            timedOut ? 'request_timeout' : 'temporarily_unavailable',
            timedOut ? 'HackMD request timed out' : 'HackMD response stream failed',
            { cause: error },
          );
          if (attempt === MAX_ATTEMPTS) throw controlled;
          lastError = controlled;
        }
      }
    } catch (error) {
      if (error instanceof HackMdSourceError) {
        if (!retryableStatus(response?.status ?? 0) || attempt === MAX_ATTEMPTS) throw error;
        lastError = error;
      } else {
        if (signal.aborted) throw abortError(signal);
        const controlled = new HackMdSourceError(
          timedOut ? 'request_timeout' : 'temporarily_unavailable',
          timedOut ? 'HackMD request timed out' : 'HackMD network request failed',
          { cause: error },
        );
        if (attempt === MAX_ATTEMPTS) throw controlled;
        lastError = controlled;
      }
    } finally {
      clearTimeout(timeout);
    }
    await waitForRetry(retryDelay(response, attempt), signal);
  }
  throw lastError ?? new HackMdSourceError('temporarily_unavailable', 'HackMD request failed');
}

async function requestJson<Output>(
  url: string,
  resource: RequestResource,
  maxBytes: number,
  parse: (input: unknown) => Output,
  signal: AbortSignal,
): Promise<Output> {
  const response = await requestText(url, resource, maxBytes, signal);
  try {
    const input: unknown = JSON.parse(response.text);
    return parse(input);
  } catch (error) {
    throw new HackMdSourceError('invalid_response', 'HackMD returned an invalid response', {
      cause: error,
    });
  }
}

async function mapConcurrent<T, R>(
  items: T[],
  concurrency: number,
  task: (item: T, signal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  const controller = new AbortController();
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let firstError: Error | undefined;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!controller.signal.aborted) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      try {
        results[index] = await task(items[index] as T, controller.signal);
      } catch (error) {
        if (firstError === undefined) {
          firstError = error instanceof Error ? error : new Error('HackMD article download failed');
          controller.abort(firstError);
        }
      }
    }
  });
  await Promise.allSettled(workers);
  if (firstError !== undefined) throw firstError;
  return results;
}

// slugify caps slugs at 80 characters, and the builder applies it again, so a suffix has to fit
// inside that cap or two long titles would be cut back to the same slug.
const SLUG_LENGTH = 80;
function withSuffix(base: string, suffix: string): string {
  if (!base) return suffix;
  return `${base.slice(0, SLUG_LENGTH - suffix.length - 1).replace(/-+$/u, '')}-${suffix}`;
}

/**
 * One URL slug per note, from its permalink or title. Notes with the same title (or a title with no
 * letters, such as only emoji) still sync: the earliest published note keeps the plain slug and the
 * others add their HackMD short ID, so adding a note never moves an existing URL. Removing the note
 * that holds the plain slug (or letting it age out of the newest 1,000) hands that slug to the next
 * oldest one. Titles that are only a number get the short ID as well.
 */
function slugsFor(notes: z.infer<typeof noteSchema>[]): Map<string, string> {
  const taken = new Set<string>();
  const result = new Map<string, string>();
  const oldestFirst = [...notes].sort(
    (a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt) || a.id.localeCompare(b.id),
  );
  for (const note of oldestFirst) {
    const suffix = slugify(note.shortId ?? note.id) || 'note';
    const base = slugify(note.permalink ?? note.title);
    // A bare number would share /blog/<n>/ with page n of the post list, so it gets the suffix too.
    const free = base && !taken.has(base) && !/^\d+$/u.test(base);
    const stem = free ? base : withSuffix(base, suffix);
    let slug = stem;
    for (let count = 2; taken.has(slug); count += 1) slug = withSuffix(stem, String(count));
    taken.add(slug);
    result.set(note.id, slug);
  }
  return result;
}

/**
 * The public notes a sync imports. One odd note never fails the whole profile: a note with an
 * unreadable publish date is left out, and past 1,000 notes only the newest 1,000 are kept.
 */
function prepareNotes(notes: z.infer<typeof noteSchema>[]): PreparedNote[] {
  const dated = notes.filter((note) => {
    if (note.publishType !== 'view' || !note.publishedAt) return false;
    if (!Number.isNaN(Date.parse(note.publishedAt))) return true;
    console.warn(`Skipping HackMD note ${note.id}: its publish date cannot be read`);
    return false;
  });
  const newest = new Set(
    [...dated]
      .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
      .slice(0, MAX_PUBLIC_POSTS),
  );
  const publicNotes = dated.filter((note) => newest.has(note));
  if (publicNotes.length === 0)
    throw new HackMdSourceError(
      'no_public_articles',
      'No public published HackMD articles were found',
    );

  const slugs = slugsFor(publicNotes);
  return publicNotes.map((note) => {
    const date = new Date(note.publishedAt);
    const modified = Date.parse(note.lastchangeAt);
    const updatedAt = modified > date.getTime() ? new Date(modified).toISOString() : undefined;
    return {
      id: note.id,
      version: note.lastchangeAt,
      title: note.title,
      slug: slugs.get(note.id) ?? note.id,
      date: date.toISOString(),
      tags: note.tags,
      ...(note.content ? { description: note.content } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };
  });
}

/**
 * Changes when a sync would import something else: a note added, removed, edited or renamed. View
 * counts and the like are not in it.
 */
function listFingerprint(notes: PreparedNote[]): string {
  const sorted = [...notes].sort((a, b) => a.id.localeCompare(b.id));
  const fields = sorted.map((note) => [
    note.id,
    note.version,
    note.title,
    note.slug,
    note.date,
    note.tags,
    note.description ?? '',
  ]);
  return createHash('sha256')
    .update(JSON.stringify([NOTE_PROCESSING_VERSION, fields]))
    .digest('hex');
}

export class HackMdSource implements ContentSource {
  readonly name = ContentSourceName.HACKMD;
  private readonly baseUrl: string;
  private readonly previous: HackMdNoteCache;
  private readonly now: () => number;
  private latest: HackMdNoteCache = {};
  private listed: string | null = null;
  constructor(
    readonly username: string,
    options: { baseUrl?: string; cache?: HackMdNoteCache; now?: () => number } = {},
  ) {
    console.info(`Content source: HackMD (${username})`);
    assert(username, 'HackMD username is required');
    this.baseUrl = new URL(options.baseUrl ?? BASE_URL).origin;
    this.previous = options.cache ?? {};
    this.now = options.now ?? Date.now;
  }

  /** The note bodies of the last getPosts call, to pass as `cache` to the next sync. */
  noteCache(): HackMdNoteCache {
    return this.latest;
  }

  /** The fingerprint of the list the last getPosts call imported, to compare with later. */
  importedList(): string | null {
    return this.listed;
  }

  /** The fingerprint of the list as it is now: one request, and no note is downloaded. */
  async currentList(signal?: AbortSignal): Promise<string> {
    return listFingerprint(await this.listNotes(signal));
  }

  private async listNotes(
    signal: AbortSignal = new AbortController().signal,
  ): Promise<PreparedNote[]> {
    const overview = await requestJson(
      `${this.baseUrl}/api/@${this.username}/overview`,
      'overview',
      MAX_OVERVIEW_BYTES,
      (input) => overviewSchema.parse(input),
      signal,
    );
    if (
      (overview.meta?.total ?? 0) > overview.notes.length ||
      (overview.meta?.totalPages ?? 1) > 1 ||
      (overview.meta?.page ?? 1) > 1
    ) {
      throw new HackMdSourceError(
        'incomplete_overview',
        'HackMD returned an incomplete article list',
      );
    }
    return prepareNotes(overview.notes);
  }

  async getPosts() {
    const notes = await this.listNotes();
    const latest: HackMdNoteCache = {};
    let totalBytes = 0;
    let reused = 0;
    const toPost = (note: PreparedNote, content: string): SourcePost => ({
      id: note.id,
      title: note.title,
      content,
      ...(note.description ? { description: note.description } : {}),
      slug: note.slug,
      date: note.date,
      tags: note.tags,
      ...(note.updatedAt ? { updatedAt: note.updatedAt } : {}),
    });
    const addBytes = (bytes: number) => {
      totalBytes += bytes;
      if (totalBytes > MAX_SYNC_BYTES)
        throw new HackMdSourceError(
          'sync_too_large',
          'HackMD articles exceed the 32 MiB sync limit',
        );
    };
    const posts = await mapConcurrent(
      notes,
      DOWNLOAD_CONCURRENCY,
      async (note, signal): Promise<SourcePost | undefined> => {
        const cached = this.previous[note.id];
        if (
          cached &&
          note.version &&
          cached.version === cacheVersion(note.version) &&
          cached.title === note.title &&
          this.now() - Date.parse(cached.fetchedAt) < NOTE_CACHE_MAX_AGE_MS
        ) {
          addBytes(Buffer.byteLength(cached.content));
          latest[note.id] = cached;
          reused += 1;
          return toPost(note, cached.content);
        }
        const result = await requestText(
          `${this.baseUrl}/${note.id}/download`,
          'article',
          MAX_ARTICLE_BYTES,
          signal,
        ).catch((error: unknown) => {
          // A note unpublished mid-sync, or one over the size limit, is left out; the rest still sync.
          if (
            error instanceof HackMdSourceError &&
            (error.code === 'article_not_found' || error.code === 'article_too_large')
          ) {
            console.warn(`Skipping HackMD note ${note.id}: ${error.message}`);
            return undefined;
          }
          throw error;
        });
        if (!result) return undefined;
        // HackMD sometimes serves an empty download for a note that has content on its page.
        // Publishing it would show a blank post, so it is left out like an unavailable note.
        if (!result.text.trim()) {
          console.warn(`Skipping HackMD note ${note.id}: HackMD returned an empty download`);
          return undefined;
        }
        addBytes(result.bytes);
        const content = sanitizeMarkdown(removeFirstH1IfMatchesTitle(result.text, note.title));
        if (note.version)
          latest[note.id] = {
            version: cacheVersion(note.version),
            title: note.title,
            content,
            fetchedAt: new Date(this.now()).toISOString(),
          };
        return toPost(note, content);
      },
    );
    this.latest = latest;
    this.listed = listFingerprint(notes);
    if (reused > 0) console.info(`Reused ${String(reused)} unchanged HackMD notes`);
    const available = posts.filter((post): post is SourcePost => post !== undefined);
    if (available.length === 0)
      throw new HackMdSourceError(
        'no_public_articles',
        'No public published HackMD articles were found',
      );
    return { posts: available };
  }

  async getAuthor() {
    const controller = new AbortController();
    const { user, team } = await requestJson(
      `${this.baseUrl}/info/@${this.username}`,
      'profile',
      MAX_PROFILE_BYTES,
      (input) => profileSchema.parse(input),
      controller.signal,
    );
    return {
      name: user?.displayName ?? team?.name ?? 'Unknown',
      bio: user?.biography ?? team?.description ?? '',
    };
  }
}
