import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testDatabaseUrl } from '../../../test/db.js';
import { createPool } from './index.js';

const MIGRATIONS = fileURLToPath(new URL('../../../drizzle', import.meta.url));
const SCRATCH = 'jarvis_migration_test';

/** A copy of the migrations that ends before `firstLeftOut`. */
async function migrationsBefore(firstLeftOut: number): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'migrations-'));
  await cp(MIGRATIONS, folder, { recursive: true });
  const file = join(folder, 'meta', '_journal.json');
  const journal = JSON.parse(await readFile(file, 'utf8')) as { entries: { idx: number }[] };
  journal.entries = journal.entries.filter((entry) => entry.idx < firstLeftOut);
  await writeFile(file, JSON.stringify(journal));
  return folder;
}

describe('executor provider migrations (ADR-0038)', () => {
  const admin = createPool(testDatabaseUrl());
  const url = new URL(testDatabaseUrl());
  url.pathname = `/${SCRATCH}`;
  let pool: ReturnType<typeof createPool>;
  let before: string;

  beforeAll(async () => {
    await admin.query(`drop database if exists ${SCRATCH}`);
    await admin.query(`create database ${SCRATCH}`);
    pool = createPool(url.toString());
    before = await migrationsBefore(14);
  });

  afterAll(async () => {
    await pool.end();
    await admin.query(`drop database if exists ${SCRATCH}`);
    await admin.end();
    await rm(before, { recursive: true, force: true });
  });

  it('keeps sessions, runs and the last limits, marked as claude', async () => {
    const db = drizzle(pool);
    await migrate(db, { migrationsFolder: before });
    const at = '2026-12-01T10:00:00.000Z';
    const fiveHour = { utilization: 0.25, resetsAt: at, status: 'allowed' };
    await pool.query(
      `insert into threads (id, title, created_at, updated_at) values ('th-1', 't', $1, $1)`,
      [at],
    );
    await pool.query(
      `insert into tasks (id, thread_id, title, stage, branch, started_at, updated_at)
       values ('T-1', 'th-1', 't', 'Done', 'b', $1, $1)`,
      [at],
    );
    await pool.query(
      `insert into sessions (id, role, thread_id, task_id, claude_session_id)
       values ('s-1', 'worker', 'th-1', 'T-1', 'cli-1')`,
    );
    await pool.query(
      `insert into runs (id, session_id, role, thread_id, task_id, status, started_at)
       values ('r-1', 's-1', 'worker', 'th-1', 'T-1', 'completed', $1)`,
      [at],
    );
    await pool.query(
      `insert into subscription_limits (id, five_hour, seven_day, observed_at)
       values (1, $1, null, $2)`,
      [JSON.stringify(fiveHour), at],
    );

    await migrate(db, { migrationsFolder: MIGRATIONS });

    const rows = async (query: string) => (await pool.query(query)).rows;
    expect(await rows('select provider, provider_session_id from sessions')).toEqual([
      { provider: 'claude', provider_session_id: 'cli-1' },
    ]);
    expect(await rows('select provider from tasks')).toEqual([{ provider: 'claude' }]);
    expect(await rows('select provider from runs')).toEqual([{ provider: 'claude' }]);
    expect(
      await rows('select provider, "window", used_percent, resets_at, status from provider_limits'),
    ).toEqual([
      {
        provider: 'claude',
        window: 'five_hour',
        used_percent: 25,
        resets_at: new Date(at),
        status: 'allowed',
      },
    ]);
  });
});
