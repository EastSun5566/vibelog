import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppDatabase } from '../src/database.js';
import { aiDailyUsage } from '../src/schema.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('daily AI generation counters', () => {
  const database = new AppDatabase(url ?? 'postgresql://unused');
  // A day of its own, so other tests' counts never meet these.
  const at = new Date(Date.UTC(2000 + Math.floor(Math.random() * 900), 0, 1));
  const day = at.toISOString().slice(0, 10);
  beforeAll(() =>
    migrate(database.db, {
      migrationsFolder: fileURLToPath(new URL('../src/drizzle', import.meta.url)),
    }),
  );
  afterAll(async () => {
    await database.db.delete(aiDailyUsage).where(eq(aiDailyUsage.usageDate, day));
    await database.close();
  });
  const count = async (scope: 'user' | 'global', subject: string) =>
    (
      await database.db
        .select()
        .from(aiDailyUsage)
        .where(
          and(
            eq(aiDailyUsage.usageDate, day),
            eq(aiDailyUsage.scope, scope),
            eq(aiDailyUsage.subject, subject),
          ),
        )
    )[0]?.count ?? 0;

  it('stops a writer at their limit and everyone at the global one, counting nothing refused', async () => {
    const [alice, bob] = [randomUUID(), randomUUID()];
    const limits = { user: 2, global: 3 };
    expect(await database.consumeAiGeneration(alice, limits, at)).toBe(true);
    expect(await database.consumeAiGeneration(alice, limits, at)).toBe(true);
    expect(await database.consumeAiGeneration(alice, limits, at)).toBe(false);
    expect(await count('user', alice)).toBe(2);
    expect(await count('global', '*')).toBe(2);
    expect(await database.consumeAiGeneration(bob, limits, at)).toBe(true);
    expect(await database.consumeAiGeneration(bob, limits, at)).toBe(false);
    expect(await count('user', bob)).toBe(1);
    expect(await count('global', '*')).toBe(3);
    // A start that never ran gives its count back.
    await database.refundAiGeneration(bob, at);
    expect(await count('user', bob)).toBe(0);
    expect(await count('global', '*')).toBe(2);
    expect(await database.consumeAiGeneration(bob, limits, at)).toBe(true);
  });
});
