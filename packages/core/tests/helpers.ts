import { join } from 'node:path';
import {
  createContentSnapshot,
  readSourceArtifact,
  type ContentSnapshot,
} from '../src/content/index.js';

export const fixtures = join(import.meta.dirname, '..', 'fixtures');
export const SITE = 'https://writer.example.com';

let snapshot: Promise<ContentSnapshot> | undefined;

export function fixtureSnapshot(): Promise<ContentSnapshot> {
  snapshot ??= readSourceArtifact(join(fixtures, 'source')).then((raw) =>
    createContentSnapshot(raw, { createdAt: '2026-01-01T00:00:00.000Z' }),
  );
  return snapshot;
}
