// The migration *_release_deletions.sql: every old tombstone of an agent release
// becomes one deletion record (none while another release that is not deleted has
// the version, the newer one of two tombstones), and its file, import, state and
// release rows go. Active and disabled releases, plugin releases and other import
// rows stay. Afterwards a state is always 'disabled', and the kind of a record is
// checked. It also works on an empty database and applies once.
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sql } from '../../runtime/database.mjs';
import { migrateDatabase } from '../../scripts/selfhost.mjs';
import { serverDeskRoot } from '../support/paths.mjs';
import { testDatabase } from '../support/postgres.mjs';

const shipped = fileURLToPath(new URL('../../drizzle/', import.meta.url));
const migration = (await readdir(shipped)).find(name => /^\d{4}_release_deletions\.sql$/.test(name));
const sha = character => character.repeat(64);
const refused = constraint => error => error.code === '23514' && error.constraint_name === constraint;

/** A database migrated with the shipped migrations before this one; migrate() applies it. */
async function beforeMigration(run) {
  assert.ok(migration, 'the migration exists');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'serverdesk-release-deletions-'));
  const database = await testDatabase({ template: false });
  try {
    const earlier = (await readdir(shipped)).filter(name => /^\d{4}_.+\.sql$/.test(name) && name < migration).sort();
    for (const name of earlier) await copyFile(path.join(shipped, name), path.join(directory, name));
    await migrateDatabase(database, { directory });
    const migrate = async () => {
      await copyFile(path.join(shipped, migration), path.join(directory, migration));
      assert.deepEqual(await migrateDatabase(database, { directory }), { applied: 1, total: earlier.length + 1 });
      assert.deepEqual(await migrateDatabase(database, { directory }), { applied: 0, total: earlier.length + 1 }, 'a second migrate applies nothing');
    };
    return await run({ database, migrate });
  } finally {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
}
const ids = async (database, statement) => (await database.query(statement)).map(row => row.id);

test('each tombstone becomes one record and its rows go; everything else stays', () => beforeMigration(async ({ database, migrate }) => {
  const release = async (id, version, { state, at = 1, by = 'owner', files = 2 } = {}) => {
    await database.exec(sql`INSERT INTO agent_releases(id,version,manifest,signature,sha256,size,created_at) VALUES(${id},${version},'{}','c2ln',${sha('a')},5,1)`);
    for (let n = 0; n < files; n++) await database.exec(sql`INSERT INTO agent_release_files(release_id,path,size,sha256,chunks) VALUES(${id},${`/downloads/${id}-${n}`},5,${sha('b')},'[]')`);
    if (state) await database.exec(sql`INSERT INTO agent_release_states(release_id,state,updated_at,updated_by) VALUES(${id},${state},${at},${by})`);
  };
  const importRow = (tag, status, releaseId, { version = '1.0.0', reason = null, kind = 'agent' } = {}) =>
    database.exec(sql`INSERT INTO agent_release_imports(tag,source,version,status,reason,release_id,attempted_at,kind) VALUES(${tag},'github',${version},${status},${reason},${releaseId},1,${kind})`);
  await release('active', '5.0.0');
  await release('disabled', '4.9.0', { state: 'disabled', at: 7, by: 'other' });
  await release('gone', '4.8.0', { state: 'deleted', at: 100, by: 'owner-a' });
  await release('dev', '4.8.1-dev.abc1234', { state: 'deleted', at: 110, by: 'owner-b' });
  await release('twice-old', '4.7.0', { state: 'deleted', at: 200, by: 'first' });
  await release('twice-new', '4.7.0', { state: 'deleted', at: 300, by: 'second' });
  await release('replaced', '4.6.0', { state: 'deleted', at: 400 });
  await release('replacement', '4.6.0');
  await release('replaced-disabled', '4.5.0', { state: 'deleted', at: 500, files: 0 });
  await release('replacement-disabled', '4.5.0', { state: 'disabled', at: 8 });
  // A state without its release (no foreign key) only goes.
  await database.exec(sql`INSERT INTO agent_release_states(release_id,state,updated_at,updated_by) VALUES('orphan','deleted',1,'owner')`);
  await database.exec(sql`INSERT INTO plugin_releases(id,name,version,manifest,signature,sha256,size,created_at,state) VALUES('plugin','dhcp','1.0.0','{}','x',${sha('a')},1,1,'disabled')`);
  await database.exec(sql`INSERT INTO plugin_release_files(release_id,path,size,sha256,chunks) VALUES('plugin','/downloads/plugin',1,${sha('a')},'[]')`);
  await importRow('agent-v5.0.0', 'imported', 'active');
  await importRow('agent-v4.8.0', 'present', 'gone');
  await importRow('agent-v4.8.1-dev.abc1234', 'imported', 'dev');
  // A rebuilt release with the version of a tombstone failed without a release id.
  await importRow('agent-v4.7.0', 'failed', null, { reason: 'versionConflict' });
  await importRow('agent-v4.6.0', 'imported', 'replacement');
  await importRow('agent-v4.5.0', 'present', 'replaced-disabled');
  await importRow('agent-v4.4.0', 'failed', null, { reason: 'rateLimited' });
  await importRow('plugin-dhcp-v1.0.0', 'imported', 'plugin', { kind: 'plugin' });

  await migrate();
  assert.deepEqual(await database.query(sql`SELECT tag,kind,version,deleted_at,deleted_by,reimport_requested_at FROM release_deletions ORDER BY tag`), [
    { tag: 'agent-v4.7.0', kind: 'agent', version: '4.7.0', deleted_at: 300, deleted_by: 'second', reimport_requested_at: null },
    { tag: 'agent-v4.8.0', kind: 'agent', version: '4.8.0', deleted_at: 100, deleted_by: 'owner-a', reimport_requested_at: null },
    { tag: 'agent-v4.8.1-dev.abc1234', kind: 'agent', version: '4.8.1-dev.abc1234', deleted_at: 110, deleted_by: 'owner-b', reimport_requested_at: null },
  ], 'one record per version; none for 4.6.0 and 4.5.0, which another release has');
  const kept = ['active', 'disabled', 'replacement', 'replacement-disabled'];
  assert.deepEqual(await ids(database, sql`SELECT id FROM agent_releases ORDER BY id`), kept);
  assert.deepEqual(await ids(database, sql`SELECT DISTINCT release_id AS id FROM agent_release_files ORDER BY id`), kept);
  assert.equal(Number((await database.one(sql`SELECT count(*) AS n FROM agent_release_files`)).n), 8, 'the files of the kept releases stay');
  assert.deepEqual(await database.query(sql`SELECT release_id,state,updated_at,updated_by FROM agent_release_states ORDER BY release_id`), [
    { release_id: 'disabled', state: 'disabled', updated_at: 7, updated_by: 'other' },
    { release_id: 'replacement-disabled', state: 'disabled', updated_at: 8, updated_by: 'owner' },
  ]);
  assert.deepEqual(await database.query(sql`SELECT id,state FROM plugin_releases`), [{ id: 'plugin', state: 'disabled' }]);
  assert.deepEqual(await ids(database, sql`SELECT release_id AS id FROM plugin_release_files`), ['plugin']);
  assert.deepEqual((await database.query(sql`SELECT tag FROM agent_release_imports ORDER BY tag`)).map(row => row.tag),
    ['agent-v4.4.0', 'agent-v4.6.0', 'agent-v5.0.0', 'plugin-dhcp-v1.0.0'], 'only the import rows of the tombstones and of the recorded tags go');
}));

test('on an empty database the migration adds the table and both constraints', () => beforeMigration(async ({ database, migrate }) => {
  await migrate();
  assert.deepEqual(await database.query(sql`SELECT tag FROM release_deletions`), []);
  await assert.rejects(database.exec(sql`INSERT INTO agent_release_states(release_id,state,updated_at,updated_by) VALUES('x','deleted',1,'owner')`), refused('agent_release_states_state_check'));
  await database.exec(sql`INSERT INTO agent_release_states(release_id,state,updated_at,updated_by) VALUES('x','disabled',1,'owner')`);
  const record = (tag, kind) => database.exec(sql`INSERT INTO release_deletions(tag,kind,version,deleted_at,deleted_by) VALUES(${tag},${kind},'1.0.0',1,'owner')`);
  await assert.rejects(record('other-v1.0.0', 'other'), refused('release_deletions_kind_check'));
  await record('agent-v1.0.0', 'agent');
  await record('plugin-dhcp-v1.0.0', 'plugin');
  await assert.rejects(record('agent-v1.0.0', 'agent'), error => error.code === '23505', 'the tag is the key');
  const columns = await database.query(sql`SELECT column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name='release_deletions' ORDER BY ordinal_position`);
  assert.deepEqual(columns.map(row => [row.column_name, row.data_type, row.is_nullable]), [
    ['tag', 'text', 'NO'], ['kind', 'text', 'NO'], ['version', 'text', 'NO'], ['deleted_at', 'bigint', 'NO'], ['deleted_by', 'text', 'NO'], ['reimport_requested_at', 'bigint', 'YES'],
  ]);
}));

test('the code no longer reads or writes the state deleted', async () => {
  for (const file of ['lib/server/agent/releases.ts', 'lib/server/agent/release-source.ts', 'lib/server/agent/release-deletion.ts', 'lib/server/agent/release-rollout.ts', 'lib/server/agent/agent-channel.ts', 'runtime/release-import.mjs']) {
    assert.doesNotMatch(await readFile(path.join(serverDeskRoot, file), 'utf8'), /state\s*(?:=|<>)+\s*'deleted'/, file);
  }
});
