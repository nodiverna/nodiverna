// The migration *_agent_min_portal.sql: an agent release from GitHub that failed
// with manifestInvalid loses its fingerprint, so the next check tries it again.
// Every other import row and the check request stay. It also works on an empty
// database and applies once. Then one daily check per case: a valid release with
// minPortalVersion is imported; an invalid one fails, gets its fingerprint back
// and is skipped by the next daily check.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentReleaseFiles } from '../../runtime/agent-release-verify.mjs';
import { sql } from '../../runtime/database.mjs';
import { releaseAssetUrl, releaseListUrl, runReleaseCheck } from '../../runtime/release-import.mjs';
import { createStorage } from '../../runtime/storage.mjs';
import { migrateDatabase } from '../../scripts/selfhost.mjs';
import { testDatabase } from '../support/postgres.mjs';

const shipped = fileURLToPath(new URL('../../drizzle/', import.meta.url));
const migration = (await readdir(shipped)).find(name => /^\d{4}_agent_min_portal\.sql$/.test(name));
const publisher = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const publicKeyPem = publisher.publicKey.export({ type: 'spki', format: 'pem' });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

/** A database migrated with the shipped migrations before this one; migrate() applies this one only. */
async function beforeMigration(run) {
  assert.equal(migration, '0049_agent_min_portal.sql');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'serverdesk-agent-min-portal-'));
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
    return await run({ database, migrate, directory });
  } finally {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
}
const insert = (database, { tag, kind = 'agent', source = 'github', status = 'failed', reason = 'manifestInvalid', releaseId = null, fingerprint = 'assets', version = '4.23.0' }) => database.exec(sql`INSERT INTO agent_release_imports(tag,source,version,status,reason,release_id,fingerprint,attempted_at,kind)
  VALUES(${tag},${source},${version},${status},${reason},${releaseId},${fingerprint},5,${kind})`);
const rows = database => database.query(sql`SELECT * FROM agent_release_imports ORDER BY tag`);
const sourceRow = database => database.one(sql`SELECT * FROM agent_release_source WHERE id=1`);

test('only the failed GitHub agent rows with manifestInvalid lose their fingerprint', () => beforeMigration(async ({ database, migrate }) => {
  await insert(database, { tag: 'agent-v4.23.0' });
  await insert(database, { tag: 'agent-v4.24.0-dev.abc1234', version: '4.24.0-dev.abc1234' });
  await insert(database, { tag: 'agent-v4.22.9', fingerprint: null });
  // Each of these differs in one column that must match (only a failed row may have a reason).
  await insert(database, { tag: 'plugin-dhcp-v1.0.0', kind: 'plugin', version: '1.0.0' });
  await insert(database, { tag: 'agent-v4.21.0', source: 'folder' });
  await insert(database, { tag: 'agent-v4.20.0', status: 'imported', reason: null });
  await insert(database, { tag: 'agent-v4.20.1', status: 'present', reason: null });
  for (const [index, reason] of ['signatureInvalid', 'hashMismatch', 'versionConflict', 'assetsMissing', 'tooLarge', 'rateLimited'].entries()) await insert(database, { tag: `agent-v4.19.${index}`, reason });
  const before = await rows(database), source = await sourceRow(database);
  await migrate();
  const cleared = ['agent-v4.22.9', 'agent-v4.23.0', 'agent-v4.24.0-dev.abc1234'];
  assert.deepEqual(await rows(database), before.map(row => cleared.includes(row.tag) ? { ...row, fingerprint: null } : row), 'no other row and no other column changes');
  assert.equal((await rows(database)).filter(row => row.fingerprint === null).length, cleared.length);
  assert.deepEqual(await sourceRow(database), source, 'no check is requested');
}));

test('the migration works on an empty table', () => beforeMigration(async ({ database, migrate }) => {
  await migrate();
  assert.deepEqual(await rows(database), []);
}));

/** A signed agent release with its five GitHub assets. */
function buildRelease(version, minPortalVersion) {
  const names = agentReleaseFiles(version), zip = Buffer.from(`zip ${version}`), exe = Buffer.from(`exe ${version}`);
  const manifest = JSON.stringify({
    version, protocolVersion: 3, minProtocolVersion: 3, minPortalVersion, os: ['Windows 11 Pro'], arch: 'x64', path: `/downloads/${names.zip}`, sha256: hash(zip), size: zip.length,
    layout: 'single-exe', exe: { path: `/downloads/${names.exe}`, sha256: hash(exe), size: exe.length }, changelog: { features: ['A'], fixes: [] }, createdAt: '2026-12-01T00:00:00.000Z',
  });
  const signature = sign('sha256', Buffer.from(manifest), publisher.privateKey).toString('base64');
  const record = { id: randomUUID(), version, manifest, signature, sha256: hash(zip), size: zip.length, createdAt: 1 };
  const files = { zip, exe, record: Buffer.from(JSON.stringify(record)), manifest: Buffer.from(manifest), signature: Buffer.from(signature) };
  const kinds = ['zip', 'exe', 'record', 'manifest', 'signature'];
  const assets = kinds.map((kind, index) => ({ id: index + 1, name: names[kind], state: 'uploaded', size: files[kind].length, updated_at: '2026-12-01T00:00:00Z' }));
  let downloads = 0;
  const fetch = async url => {
    if (url === releaseListUrl) return Response.json([{ tag_name: `agent-v${version}`, draft: false, prerelease: false, assets }]);
    const index = assets.findIndex(asset => releaseAssetUrl(asset.id) === url);
    assert.ok(index >= 0, `unexpected request ${url}`);
    downloads++;
    return new Response(files[kinds[index]]);
  };
  return { tag: `agent-v${version}`, fetch, downloads: () => downloads };
}

// The failed row as the old portal leaves it: a first check gets a refused manifest (broken) for the same
// listed assets, so the row has manifestInvalid and their fingerprint.
for (const [label, minPortalVersion, expected] of [['a valid release is imported', '0.2.0', 'imported'], ['an invalid release fails and is then skipped again', '0.2', 'failed']]) {
  test(`the next daily check tries the release again: ${label}`, () => beforeMigration(async ({ database, migrate, directory }) => {
    const release = buildRelease('4.23.0', minPortalVersion);
    const storage = createStorage({ OBJECT_STORAGE_DRIVER: 'filesystem', OBJECT_STORAGE_PATH: path.join(directory, 'objects') });
    let time = Date.UTC(2026, 11, 2);
    const timers = { setInterval: () => ({ unref() { return this; } }), clearInterval() {} };
    const check = () => { time += 24 * 3_600_000; return runReleaseCheck(database, { trigger: 'maintenance', storage, fetch: release.fetch, clock: () => time, timers, log: () => {}, publicKeyPem }); };
    const row = () => database.one(sql`SELECT status,reason,fingerprint FROM agent_release_imports WHERE tag=${release.tag}`);
    const broken = buildRelease('4.23.0', '0.2');
    await runReleaseCheck(database, { trigger: 'maintenance', storage, fetch: async url => url === releaseListUrl ? release.fetch(url) : broken.fetch(url), clock: () => time, timers, log: () => {}, publicKeyPem });
    const { fingerprint, ...failed } = await row();
    assert.deepEqual([failed, typeof fingerprint], [{ status: 'failed', reason: 'manifestInvalid' }, 'string']);
    const start = release.downloads();
    assert.equal((await check()).failed, 1);
    assert.equal(release.downloads(), start, 'before the migration the daily check skips the release');
    await migrate();
    assert.equal((await row()).fingerprint, null);

    const result = await check();
    assert.deepEqual([result.status, result.imported, result.failed], ['ok', expected === 'imported' ? 1 : 0, expected === 'failed' ? 1 : 0]);
    assert.deepEqual(await row(), { status: expected, reason: expected === 'failed' ? 'manifestInvalid' : null, fingerprint }, 'the fingerprint is back');
    const tried = release.downloads();
    assert.ok(tried > start, 'the release was tried again');
    const next = await check();
    assert.deepEqual([next.present, next.failed, release.downloads()], [expected === 'imported' ? 1 : 0, expected === 'failed' ? 1 : 0, tried], 'the next daily check downloads nothing');
  }));
}
