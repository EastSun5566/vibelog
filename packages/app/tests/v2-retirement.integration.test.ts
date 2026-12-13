import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../src/drizzle', import.meta.url));
const RETIREMENT = 12;
const PRE_V3_RELEASES = 14;

/** A copy of the migrations up to, but not including, the one at `index`. */
async function migrationsBefore(directory: string, index: number): Promise<void> {
  await cp(migrations, directory, { recursive: true });
  const path = join(directory, 'meta', '_journal.json');
  const journal = JSON.parse(await readFile(path, 'utf8')) as { entries: { idx: number }[] };
  journal.entries = journal.entries.filter((entry) => entry.idx < index);
  await writeFile(path, JSON.stringify(journal));
}

describe.skipIf(!url)('0012_retire_v2_design and 0013_drop_v2_design', () => {
  const name = `vibelog_v2_retirement_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new Pool({ connectionString: url, max: 1 });
  let pool: Pool;
  let work: string;
  let throughRetirement: string;
  const id = {
    user: randomUUID(),
    blog: randomUUID(),
    draft: randomUUID(),
    releaseArtifact: randomUUID(),
    theme: randomUUID(),
    release: randomUUID(),
    v2Operation: randomUUID(),
    syncOperation: randomUUID(),
    v2Preview: randomUUID(),
    v3Preview: randomUUID(),
  };
  const query = async <T>(text: string, values: unknown[] = []) =>
    (await pool.query(text, values)).rows as T[];

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${name}`);
    const target = new URL(url ?? '');
    target.pathname = `/${name}`;
    pool = new Pool({ connectionString: target.href, max: 2 });
    work = await mkdtemp(join(tmpdir(), 'vibelog-migrations-'));
    await migrationsBefore(work, RETIREMENT);
    await migrate(drizzle(pool), { migrationsFolder: work });
    throughRetirement = await mkdtemp(join(tmpdir(), 'vibelog-migrations-'));
    await migrationsBefore(throughRetirement, RETIREMENT + 1);

    await query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'Writer', 'writer@example.com')`,
      [id.user],
    );
    await query(
      `INSERT INTO blogs (id, user_id, username, hackmd_username, state, draft_artifact_id, draft_design_revision_id)
       VALUES ($1, $2, 'writer', 'writer', 'ready', $3, $4)`,
      [id.blog, id.user, id.draft, id.theme],
    );
    await query(
      `INSERT INTO artifacts (id, blog_id, kind, key_prefix, state) VALUES
        ($1, $3, 'draft', 'test/draft', 'ready'), ($2, $3, 'release', 'test/release', 'ready')`,
      [id.draft, id.releaseArtifact, id.blog],
    );
    await query(
      `INSERT INTO theme_revisions (id, blog_id, config, description, active)
       VALUES ($1, $2, '{}'::jsonb, 'V2 theme', true)`,
      [id.theme, id.blog],
    );
    await query(
      `INSERT INTO published_releases (id, blog_id, theme_revision_id, artifact_id, active)
       VALUES ($1, $2, $3, $4, true)`,
      [id.release, id.blog, id.theme, id.releaseArtifact],
    );
    await query(
      `INSERT INTO operations (id, user_id, blog_id, type, status, payload) VALUES
        ($1, $3, $4, 'generate_design', 'succeeded', '{}'::jsonb),
        ($2, $3, $4, 'sync', 'succeeded', '{}'::jsonb)`,
      [id.v2Operation, id.syncOperation, id.user, id.blog],
    );
    const fresh = new Date(Date.now() + 3_600_000);
    await query(
      `INSERT INTO profile_previews (id, name_key, hackmd_username, label, state, draft_artifact_id, design, expires_at)
       VALUES ($1, 'v2', 'v2', 'v2-label', 'ready', $2, '{}'::jsonb, $4),
              ($3, 'v3', 'v3', 'v3-label', 'ready', $3, NULL, $4)`,
      [id.v2Preview, randomUUID(), id.v3Preview, fresh],
    );

    await migrate(drizzle(pool), { migrationsFolder: throughRetirement });
  });

  afterAll(async () => {
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.end();
    if (work) await rm(work, { recursive: true, force: true });
    if (throughRetirement) await rm(throughRetirement, { recursive: true, force: true });
  });

  it('deletes V2 operations and refuses new ones', async () => {
    const rows = await query<{ id: string }>(`SELECT id FROM operations ORDER BY id`);
    expect(rows.map((row) => row.id)).toEqual([id.syncOperation]);
    await expect(
      query(
        `INSERT INTO operations (id, user_id, blog_id, type, status, payload)
         VALUES ($1, $2, $3, 'apply_design', 'queued', '{}'::jsonb)`,
        [randomUUID(), id.user, id.blog],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('expires only V2 previews past the prune window', async () => {
    const rows = await query<{ id: string; expires_at: Date }>(
      `SELECT id, expires_at FROM profile_previews`,
    );
    const expiry = new Map(rows.map((row) => [row.id, row.expires_at.getTime()]));
    expect(expiry.get(id.v2Preview)).toBeLessThan(Date.now() - 7 * 24 * 3_600_000);
    expect(expiry.get(id.v3Preview)).toBeGreaterThan(Date.now());
  });

  it('retires the V2 draft but keeps the release and its artifact', async () => {
    const artifacts = await query<{ id: string; state: string }>(
      `SELECT id, state FROM artifacts ORDER BY kind`,
    );
    expect(Object.fromEntries(artifacts.map((row) => [row.id, row.state]))).toEqual({
      [id.draft]: 'cleanup_pending',
      [id.releaseArtifact]: 'ready',
    });
    expect(
      await query(`SELECT draft_artifact_id, draft_design_revision_id FROM blogs WHERE id = $1`, [
        id.blog,
      ]),
    ).toEqual([{ draft_artifact_id: null, draft_design_revision_id: null }]);
    expect(
      await query(`SELECT active FROM published_releases WHERE id = $1`, [id.release]),
    ).toEqual([{ active: true }]);
  });

  it('lets the V2 themes go without touching releases from before V3', async () => {
    // The release no longer depends on its theme, so the next migration can drop the table.
    await query(`DELETE FROM theme_revisions WHERE id = $1`, [id.theme]);
    await query(`INSERT INTO published_releases (id, blog_id, artifact_id) VALUES ($1, $2, $3)`, [
      randomUUID(),
      id.blog,
      id.releaseArtifact,
    ]);
    expect(await query(`SELECT count(*)::int AS n FROM published_releases`)).toEqual([{ n: 2 }]);
  });

  it('drops the V2 tables and columns, and keeps the releases from before V3', async () => {
    const throughDrop = await mkdtemp(join(tmpdir(), 'vibelog-migrations-'));
    await migrationsBefore(throughDrop, PRE_V3_RELEASES);
    await migrate(drizzle(pool), { migrationsFolder: throughDrop });
    await rm(throughDrop, { recursive: true, force: true });

    const tables = await query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name IN ('theme_revisions', 'preview_sessions')`,
    );
    expect(tables).toEqual([]);
    const columns = await query<{ column: string }>(
      `SELECT table_name || '.' || column_name AS column FROM information_schema.columns
       WHERE table_schema = 'public' AND (table_name, column_name) IN (
         ('blogs', 'draft_artifact_id'), ('blogs', 'draft_design_revision_id'),
         ('published_releases', 'theme_revision_id'),
         ('profile_previews', 'design'), ('profile_previews', 'design_source'))`,
    );
    expect(columns).toEqual([]);
    expect(
      await query(`SELECT active, artifact_id FROM published_releases WHERE id = $1`, [id.release]),
    ).toEqual([{ active: true, artifact_id: id.releaseArtifact }]);
    expect(
      await query(`SELECT draft_artifact_id FROM profile_previews WHERE id = $1`, [id.v3Preview]),
    ).toEqual([{ draft_artifact_id: id.v3Preview }]);
  });
});

describe.skipIf(!url)('0014_drop_pre_v3_releases', () => {
  const name = `vibelog_pre_v3_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new Pool({ connectionString: url, max: 1 });
  let pool: Pool;
  let work: string;
  const hash = 'a'.repeat(64);
  const id = {
    user: randomUUID(),
    blog: randomUUID(),
    v2Artifact: randomUUID(),
    v3Artifact: randomUUID(),
    contentArtifact: randomUUID(),
    snapshot: randomUUID(),
    design: randomUUID(),
    v2Release: randomUUID(),
    v3Release: randomUUID(),
  };
  const query = async <T>(text: string, values: unknown[] = []) =>
    (await pool.query(text, values)).rows as T[];
  const insertRelease = (values: Record<string, unknown>) => {
    const columns = Object.keys(values);
    return query(
      `INSERT INTO published_releases (${columns.join(', ')})
       VALUES (${columns.map((_, index) => `$${String(index + 1)}`).join(', ')})`,
      Object.values(values),
    );
  };
  const v3Release = (releaseId: string) => ({
    id: releaseId,
    blog_id: id.blog,
    artifact_id: id.v3Artifact,
    snapshot: '{}',
    engine_version: '1.0.0',
    content_snapshot_id: id.snapshot,
    design_revision_v3_id: id.design,
    manifest_hash: hash,
  });

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${name}`);
    const target = new URL(url ?? '');
    target.pathname = `/${name}`;
    pool = new Pool({ connectionString: target.href, max: 2 });
    work = await mkdtemp(join(tmpdir(), 'vibelog-migrations-'));
    await migrationsBefore(work, PRE_V3_RELEASES);
    await migrate(drizzle(pool), { migrationsFolder: work });

    await query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, 'Writer', 'writer@example.com')`,
      [id.user],
    );
    await query(
      `INSERT INTO blogs (id, user_id, username, hackmd_username, state)
       VALUES ($1, $2, 'writer', 'writer', 'ready')`,
      [id.blog, id.user],
    );
    await query(
      `INSERT INTO artifacts (id, blog_id, kind, key_prefix, state) VALUES
        ($1, $4, 'release', 'test/v2', 'ready'), ($2, $4, 'release', 'test/v3', 'ready'),
        ($3, $4, 'content', 'test/content', 'ready')`,
      [id.v2Artifact, id.v3Artifact, id.contentArtifact, id.blog],
    );
    await query(`INSERT INTO design_workspaces (hash, files, bytes) VALUES ($1, '{}', 0)`, [hash]);
    await query(
      `INSERT INTO design_revisions_v3 (id, blog_id, workspace_hash, engine_version, source)
       VALUES ($1, $2, $3, '1.0.0', 'system')`,
      [id.design, id.blog, hash],
    );
    await query(
      `INSERT INTO content_snapshots (id, blog_id, snapshot_hash, artifact_id, schema_version, post_count)
       VALUES ($1, $2, $3, $4, 1, 0)`,
      [id.snapshot, id.blog, hash, id.contentArtifact],
    );
    // A release from before V3, and a V3 release recorded before sizes were (0010).
    await insertRelease({ id: id.v2Release, blog_id: id.blog, artifact_id: id.v2Artifact });
    await insertRelease({ ...v3Release(id.v3Release), active: true });

    await migrate(drizzle(pool), { migrationsFolder: migrations });
  });

  afterAll(async () => {
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.end();
    if (work) await rm(work, { recursive: true, force: true });
  });

  it('deletes the releases from before V3 and hands their files to cleanup', async () => {
    expect(
      await query(`SELECT id, active, file_count, total_bytes FROM published_releases`),
    ).toEqual([{ id: id.v3Release, active: true, file_count: 0, total_bytes: '0' }]);
    const artifacts = await query<{ id: string; state: string }>(
      `SELECT id, state FROM artifacts WHERE kind = 'release'`,
    );
    expect(Object.fromEntries(artifacts.map((row) => [row.id, row.state]))).toEqual({
      [id.v2Artifact]: 'cleanup_pending',
      [id.v3Artifact]: 'ready',
    });
  });

  it('requires every V3 field on a release', async () => {
    await expect(
      insertRelease({ id: randomUUID(), blog_id: id.blog, artifact_id: id.v3Artifact }),
    ).rejects.toMatchObject({ code: '23502' });
    await expect(
      insertRelease({
        ...v3Release(randomUUID()),
        file_count: 1,
        total_bytes: 1,
        manifest_hash: 'x',
      }),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('leaves content_version for the next migration to drop', async () => {
    expect(
      await query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_name = 'published_releases' AND column_name = 'content_version'`,
      ),
    ).toEqual([{ column_name: 'content_version' }]);
  });
});
