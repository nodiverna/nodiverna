// The portal releases of the release check (runtime/portal-releases.mjs, runtime/release-import.mjs) on PostgreSQL
// with a fake GitHub. Covered: only published stable releases vX.Y.Z count, whatever the dev builds switch says; the
// 10 highest versions with their notes (text, cut at a line end) and never a URL; a removed release; a list that is cut
// at three pages removes nothing and keeps checked_at; a failed list, a lost lease and a failing portal part change
// nothing else; no additional request and no download.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sql } from '../../runtime/database.mjs';
import { portalReleaseLimits, portalReleasesOf } from '../../runtime/portal-releases.mjs';
import { maintenanceReleaseCheck, releaseListUrl, runReleaseCheck } from '../../runtime/release-import.mjs';
import { createStorage } from '../../runtime/storage.mjs';
import { sourceDatabase } from '../support/source-database.mjs';

const timers = { setInterval: () => ({ unref() { return this; } }), clearInterval() {} };
const published = '2026-11-20T10:00:00Z';
/** A GitHub list entry; a portal release has no assets that the portal reads. */
const entry = (tag, fields = {}) => ({ tag_name: tag, draft: false, prerelease: false, published_at: published, body: `Notes of ${tag}`, html_url: `https://evil.example/${tag}`, assets: [{ id: 1, name: 'image.txt', browser_download_url: 'https://evil.example/image.txt' }], ...fields });
const pageUrl = page => `https://api.github.com/repositories/1/releases?per_page=100&page=${page}`;
/** A fake GitHub with these list pages; every further request fails. `before` runs before each answer. */
function github(pages, { before = async () => {}, status = 200 } = {}) {
  const calls = [];
  return {
    calls,
    fetch: async url => {
      calls.push(url);
      await before(url);
      if (status !== 200) return new Response('{}', { status });
      const index = url === releaseListUrl ? 0 : pages.findIndex((_page, number) => number > 0 && url === pageUrl(number + 1));
      if (index < 0) throw new TypeError(`unexpected request ${url}`);
      return Response.json(pages[index], { headers: index + 1 < pages.length ? { link: `<${pageUrl(index + 2)}>; rel="next"` } : {} });
    },
  };
}

async function fixture(run) {
  const database = await sourceDatabase(), directory = await mkdtemp(path.join(os.tmpdir(), 'sd-portal-check-'));
  const storage = createStorage({ OBJECT_STORAGE_DRIVER: 'filesystem', OBJECT_STORAGE_PATH: path.join(directory, 'objects') });
  let time = Date.UTC(2026, 11, 1, 12);
  const logs = [], options = gh => ({ storage, fetch: gh.fetch, clock: () => time++, timers, log: line => logs.push(line) });
  const check = gh => runReleaseCheck(database, { trigger: 'maintenance', ...options(gh) });
  const rows = async () => (await database.query(sql`SELECT * FROM portal_releases`)).sort((a, b) => a.version.localeCompare(b.version, 'en', { numeric: true }));
  const versions = async () => (await rows()).map(row => row.version);
  const checkedAt = async () => (await database.one(sql`SELECT checked_at FROM portal_update_state WHERE id=1`))?.checked_at ?? null;
  const source = () => database.one(sql`SELECT last_status,last_error,lease_holder,lease_until FROM agent_release_source WHERE id=1`);
  try { await run({ database, check, options, rows, versions, checkedAt, source, logs, now: () => time }); } finally { await database.close(); await rm(directory, { recursive: true, force: true }); }
}
const ok = { status: 'ok', imported: 0, present: 0, failed: 0, removedChunks: 0 };

test('only published stable releases vX.Y.Z count, also with dev builds on, with one list request and no download', () => fixture(async ({ database, check, rows, checkedAt, source, logs, now }) => {
  const list = [
    entry('v0.2.0'), entry('v0.10.0', { published_at: '2026-11-30T08:00:00Z' }), entry('v0.0.0', { published_at: null, body: null }),
    entry('v0.3.0', { draft: true }), entry('v0.4.0', { prerelease: true }), entry('v0.5.0', { draft: undefined }), entry('v0.6.0', { prerelease: undefined }), entry('v0.7.0', { draft: 'false' }),
    ...['v1.2.3-rc.1', 'v1.2.3-dev.abc1234', '1.2.3', 'V1.2.3', 'v01.2.3', 'v1.02.3', 'v1.2', 'v1.2.3.4', 'v1.2.3\n', ' v1.2.3', 'edge-abc1234', 'dev', 'agent-dev-v1.2.3', 'x-plugin-v1.2.3'].map(tag => entry(tag)),
    entry('agent-v9.9.9', { prerelease: true }), entry('plugin-dns-v9.9.9', { prerelease: true }), entry('agent-v9.9.9-dev.abc1234', { draft: true }),
    null, 'text', 7, { tag_name: 5, draft: false, prerelease: false },
  ];
  for (const devBuilds of [false, true]) {
    await database.exec(sql`DELETE FROM portal_releases`);
    await database.exec(sql`UPDATE agent_release_source SET dev_builds=${devBuilds} WHERE id=1`);
    const gh = github([list]), before = now();
    assert.deepEqual(await check(gh), ok);
    assert.deepEqual(gh.calls, [releaseListUrl], 'exactly the list request of the check');
    assert.deepEqual(await rows(), [
      { version: '0.0.0', published_at: null, notes: '', notes_truncated: false },
      { version: '0.2.0', published_at: Date.parse(published), notes: 'Notes of v0.2.0', notes_truncated: false },
      { version: '0.10.0', published_at: Date.UTC(2026, 10, 30, 8), notes: 'Notes of v0.10.0', notes_truncated: false },
    ], 'every column: there is no URL');
    assert.ok(await checkedAt() >= before && await checkedAt() < now(), 'the time of this list');
  }
  assert.deepEqual([await source(), logs], [{ last_status: 'ok', last_error: null, lease_holder: null, lease_until: null }, []]);
}));

test('agent and plugin releases in the list are no portal releases, and their failures stay as before', () => fixture(async ({ database, check, versions }) => {
  const gh = github([[entry('agent-v4.0.0'), entry('v0.1.0'), entry('plugin-dns-v1.0.0')]]);
  assert.deepEqual(await check(gh), { ...ok, failed: 2 });
  assert.deepEqual(gh.calls, [releaseListUrl]);
  assert.deepEqual(await versions(), ['0.1.0']);
  assert.deepEqual((await database.query(sql`SELECT tag,reason FROM agent_release_imports ORDER BY tag`)).map(row => [row.tag, row.reason]), [['agent-v4.0.0', 'assetsMissing'], ['plugin-dns-v1.0.0', 'pluginAssetsMissing']]);
}));

test('the 10 highest versions stay, compared as numbers; changed and removed releases follow the complete list', () => fixture(async ({ check, rows, versions, checkedAt }) => {
  assert.equal(portalReleaseLimits.stored, 10);
  const all = Array.from({ length: 12 }, (_, index) => `v0.${index + 1}.0`);
  // The order of the list is not the order of the versions, and a release on two pages counts once.
  await check(github([all.slice(6).map(tag => entry(tag)), all.slice(0, 7).map(tag => entry(tag))]));
  assert.deepEqual(await versions(), all.slice(2).map(tag => tag.slice(1)));
  const first = await checkedAt();
  // 0.12.0 is gone, so 0.2.0 takes its place; the notes of 0.11.0 changed.
  await check(github([all.slice(0, 11).map(tag => entry(tag, tag === 'v0.11.0' ? { body: 'New notes', published_at: 'no date' } : {}))]));
  assert.deepEqual(await versions(), all.slice(1, 11).map(tag => tag.slice(1)));
  assert.deepEqual((await rows()).at(-1), { version: '0.11.0', published_at: null, notes: 'New notes', notes_truncated: false });
  assert.ok(await checkedAt() > first);
  // A complete list without a portal release removes every row.
  await check(github([[]]));
  assert.deepEqual(await versions(), []);
}));

test('the notes are cut to 20,000 characters at a line end, with LF line ends and without NUL', () => {
  const notes = body => portalReleasesOf([entry('v1.0.0', { body })])[0], line = 'x'.repeat(99);
  assert.equal(portalReleaseLimits.notes, 20_000);
  assert.deepEqual([notes('a\r\nb\0c').notes, notes('a\r\nb\0c').notesTruncated], ['a\nbc', false]);
  for (const body of [undefined, null, 5, {}]) assert.deepEqual([notes(body).notes, notes(body).notesTruncated], ['', false]);
  const exact = 'y'.repeat(20_000);
  assert.deepEqual([notes(exact).notes, notes(exact).notesTruncated], [exact, false], 'exactly the limit is not cut');
  const long = notes(Array.from({ length: 300 }, () => line).join('\n'));
  assert.deepEqual([long.notes, long.notesTruncated], [Array.from({ length: 200 }, () => line).join('\n'), true], 'whole lines only');
  assert.equal(notes(`${exact}\nnext`).notes, exact, 'a line end right after the limit');
  const single = notes('z'.repeat(20_001));
  assert.deepEqual([single.notes.length, single.notesTruncated], [20_000, true], 'one line that is too long');
  const pair = notes(`${'z'.repeat(19_999)}\u{1F600}`);
  assert.deepEqual([pair.notes, pair.notesTruncated], ['z'.repeat(19_999), true], 'never half of a surrogate pair');
});

test('cut notes and unusual text are stored as they are', () => fixture(async ({ check, rows }) => {
  const body = `<script>alert(1)</script>\0\n${'n'.repeat(19_000)}\n${'m'.repeat(5_000)}`;
  await check(github([[entry('v1.0.0', { body })]]));
  assert.deepEqual(await rows(), [{ version: '1.0.0', published_at: Date.parse(published), notes: `<script>alert(1)</script>\n${'n'.repeat(19_000)}`, notes_truncated: true }]);
}));

test('a list that is cut at three pages only adds and updates rows and keeps checked_at; a full third page without a next link is complete', () => fixture(async ({ check, rows, versions, checkedAt }) => {
  const dev = page => Array.from({ length: 100 }, (_, index) => entry(`agent-v4.0.${page}-dev.${String(index).padStart(7, '0')}`, { prerelease: true }));
  // The first list ever is cut: its releases are stored, but no list was read completely.
  let gh = github([[entry('v0.1.0'), entry('v0.2.0')], dev(2), dev(3), [entry('v0.9.0')]]);
  assert.deepEqual(await check(gh), ok);
  assert.deepEqual([gh.calls, await versions(), await checkedAt()], [[releaseListUrl, pageUrl(2), pageUrl(3)], ['0.1.0', '0.2.0'], null]);
  await check(github([[entry('v0.1.0'), entry('v0.2.0')]]));
  const complete = await checkedAt();
  assert.ok(complete);
  // Dev pre-releases pushed both portal releases out of the three pages.
  gh = github([dev(1), dev(2), [...dev(3).slice(1), entry('v0.2.0', { body: 'Changed' })], [entry('v0.1.0')]]);
  assert.deepEqual(await check(gh), ok);
  assert.deepEqual([(await rows()).map(row => [row.version, row.notes]), await checkedAt(), gh.calls.length], [[['0.1.0', 'Notes of v0.1.0'], ['0.2.0', 'Changed']], complete, 3]);
  // Still at most 10 rows: a stored version goes only when 10 higher ones are known.
  await check(github([Array.from({ length: 9 }, (_, index) => entry(`v1.${index}.0`)), dev(2), dev(3), []]));
  assert.deepEqual(await versions(), ['0.2.0', ...Array.from({ length: 9 }, (_, index) => `1.${index}.0`)]);
  assert.equal(await checkedAt(), complete);
  // The third page is the last one: nothing was cut.
  await check(github([dev(1), dev(2), [...dev(3).slice(1), entry('v2.0.0')]]));
  assert.deepEqual(await versions(), ['2.0.0']);
  assert.ok(await checkedAt() > complete);
}));

test('a failed list changes no row and not checked_at', () => fixture(async ({ check, rows, checkedAt, source }) => {
  await check(github([[entry('v0.1.0')]]));
  const before = [await rows(), await checkedAt()];
  for (const [gh, error] of [
    [github([], { status: 500 }), 'invalidResponse'], [github([], { status: 429 }), 'rateLimited'], [github([{ not: 'a list' }]), 'invalidResponse'],
    [github([[entry('v0.2.0')], 'no list']), 'invalidResponse'], [{ fetch: async () => { throw new TypeError('offline'); } }, 'unreachable'],
  ]) {
    assert.deepEqual(await check(gh), { ...ok, status: 'failed' });
    assert.deepEqual([[await rows(), await checkedAt()], (await source()).last_error], [before, `serverMessage.releaseImport.${error}`], error);
  }
}));

test('a check that lost its lease writes no portal release; the check with the lease does', () => fixture(async ({ database, check, versions, checkedAt, source, logs }) => {
  const gh = github([[entry('v0.1.0'), entry('agent-v4.0.0')]], { before: () => database.exec(sql`UPDATE agent_release_source SET lease_holder='other' WHERE id=1`) });
  assert.deepEqual(await check(gh), { status: 'skipped' }, 'the agent part ends the check as before');
  assert.deepEqual([await versions(), await checkedAt(), (await source()).lease_holder], [[], null, 'other']);
  assert.deepEqual(logs, ['ServerDesk: The portal releases were not stored (The release check lost its lease.). The next check tries again.']);
  await database.exec(sql`UPDATE agent_release_source SET lease_holder=NULL,lease_until=NULL WHERE id=1`);
  await check(github([[entry('v0.1.0')]]));
  assert.deepEqual(await versions(), ['0.1.0']);
}));

test('the writes are one transaction: an error at its end changes nothing', () => fixture(async ({ database, check, rows, checkedAt, logs }) => {
  await check(github([[entry('v0.1.0'), entry('v0.2.0')]]));
  const before = [await rows(), await checkedAt()];
  // The last write of the transaction fails, after the delete and the insert.
  await database.exec(sql`ALTER TABLE portal_update_state ADD CONSTRAINT fixture_frozen CHECK (checked_at < 0) NOT VALID`);
  assert.deepEqual(await check(github([[entry('v0.3.0')]])), ok);
  assert.deepEqual([[await rows(), await checkedAt()], logs.length], [before, 1]);
}));

test('an error in the portal part is logged and changes neither the import result nor the state or JSON of the check', () => fixture(async ({ database, check, options, source, logs }) => {
  const list = [entry('v0.1.0'), entry('agent-v4.0.0')];
  const healthy = await check(github([list])), state = await source(), imports = () => database.query(sql`SELECT tag,status,reason FROM agent_release_imports ORDER BY tag`), rows = await imports();
  assert.deepEqual([healthy, logs], [{ ...ok, failed: 1 }, []]);
  await database.exec(sql`DROP TABLE portal_releases`);
  assert.deepEqual([await check(github([list])), await source(), await imports()], [healthy, state, rows]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^ServerDesk: The portal releases were not stored \(.*portal_releases.*\)\. The next check tries again\.$/);
  assert.deepEqual(await maintenanceReleaseCheck(database, options(github([list]))), healthy, 'the maintenance result has the same shape');
}));
