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

  it('drops the V2 tables and columns, and the releases from before V3 keep serving', async () => {
    await migrate(drizzle(pool), { migrationsFolder: migrations });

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
