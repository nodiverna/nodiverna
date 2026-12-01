// `selfhost.mjs migrate --check` on real PostgreSQL databases: the output
// {applied, pending, unknown} and the exit codes 0, 3, 4 and 1 for nothing
// pending, one pending migration, an unknown journal row, both, an empty
// database, and each error. It changes nothing and writes no backup.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDatabase, sql } from '../../runtime/database.mjs';
import { migrationCheckExitCode, usage } from '../../scripts/selfhost.mjs';
import { serverDeskRoot } from '../support/paths.mjs';
import { createTestDatabase } from '../support/postgres.mjs';

const shipped = (await readdir(path.join(serverDeskRoot, 'drizzle'))).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort();

/** A test database with the real CLI; after each check, the database and the backup folder must be as before. */
async function withDatabase(template, run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'serverdesk-migrate-check-'));
  const address = await createTestDatabase({ template }), database = createDatabase({ url: address.url, password: address.password, max: 2 });
  const backups = path.join(directory, 'backups');
  const snapshot = async () => ({
    objects: await database.query(sql`SELECT relname,relkind::text AS kind FROM pg_class WHERE relnamespace='public'::regnamespace ORDER BY relname`),
    journal: await database.one(sql`SELECT to_regclass('public._serverdesk_migrations') IS NOT NULL AS present`).then(({ present }) => present
      ? database.query(sql`SELECT name,checksum,applied_at FROM _serverdesk_migrations ORDER BY name`) : null),
  });
  const cli = (args, env = {}) => spawnSync(process.execPath, ['scripts/selfhost.mjs', 'migrate', ...args], {
    cwd: serverDeskRoot, encoding: 'utf8', timeout: 60_000, env: { ...process.env, DATABASE_URL: address.url, DATABASE_PASSWORD: address.password, BACKUP_DIRECTORY: backups, SERVERDESK_VERSION: '', ...env },
  });
  const check = async (...options) => {
    const before = await snapshot(), result = cli(['--check'], ...options);
    assert.deepEqual(await snapshot(), before, 'the database is unchanged');
    assert.equal(existsSync(backups), false, 'no backup');
    return result;
  };
  const gives = async (code, expected) => {
    const result = await check();
    assert.deepEqual([result.status, result.stderr], [code, '']);
    assert.deepEqual(JSON.parse(result.stdout), expected);
  };
  try { await run({ database, cli, check, gives }); } finally {
    await database.close();
    await address.drop();
    await rm(directory, { recursive: true, force: true });
  }
}

test('nothing pending, one pending, an unknown row and both', () => withDatabase(true, async ({ database, gives }) => {
  await gives(0, { applied: shipped, pending: [], unknown: [] });
  const last = shipped.at(-1), rest = shipped.slice(0, -1);
  await database.exec(sql`INSERT INTO _serverdesk_migrations(name,checksum,applied_at) VALUES('9999_future.sql','x',1)`);
  await gives(4, { applied: shipped, pending: [], unknown: ['9999_future.sql'] });
  await database.exec(sql`DELETE FROM _serverdesk_migrations WHERE name=${last}`);
  await gives(4, { applied: rest, pending: [last], unknown: ['9999_future.sql'] });
  await database.exec(sql`DELETE FROM _serverdesk_migrations WHERE name='9999_future.sql'`);
  await gives(3, { applied: rest, pending: [last], unknown: [] });
}));

test('an empty database has every migration pending and stays empty', () => withDatabase(false, async ({ gives }) => {
  await gives(3, { applied: [], pending: shipped, unknown: [] });
}));

test('a changed or skipped migration, a schema without a journal, no database and wrong arguments end with 1', async () => {
  const fails = (result, message) => {
    assert.equal(result.status, 1, result.stdout);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  };
  await withDatabase(true, async ({ database, cli, check }) => {
    fails(await check({ DATABASE_URL: 'postgres://serverdesk@127.0.0.1:1/serverdesk' }), /^ServerDesk: ./);
    fails(await check({ DATABASE_URL: '' }), /^ServerDesk: DATABASE_URL is not set\./);
    for (const args of [['--check', '--skip-backup'], ['--skip-backup', '--check']]) fails(cli(args), /^ServerDesk: migrate --check accepts no further arguments\./);
    fails(cli(['--check', '--check']), /^ServerDesk: Invalid or incomplete argument: --check/);
    await database.exec(sql`UPDATE _serverdesk_migrations SET checksum='changed' WHERE name=${shipped[1]}`);
    fails(await check(), /The applied migration 0001_\w+\.sql was changed\./);
    await database.exec(sql`DELETE FROM _serverdesk_migrations WHERE name=${shipped[1]}`);
    fails(await check(), /The migration journal does not match the source \(0002_\w+\.sql\)\./);
    await database.exec(sql`DROP TABLE _serverdesk_migrations`);
    fails(await check(), /contains a schema without a complete ServerDesk migration journal/);
  });
  assert.deepEqual([[[], []], [['a'], []], [[], ['b']], [['a'], ['b']]].map(([pending, unknown]) => migrationCheckExitCode({ pending, unknown })), [0, 3, 4, 4]);
  assert.ok(usage.includes('scripts/selfhost.mjs migrate --check'));
});
