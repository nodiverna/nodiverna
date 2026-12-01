// The launcher of the portal image (runtime/launcher/): the support decision and
// its order, the checks of each package in the store, the selection and the
// extraction, the trial of a new package (database check, readiness, block and
// fallback), the state file, the variables for the app, signals, exit codes and the IPC
// channel. It runs small synthetic trees signed with a throwaway key; the
// directories, the port, the time limits and the platform are injected. It
// needs tar for the packages and skips those tests with a message without it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkPackage } from '../../runtime/launcher/check.mjs';
import { createProcesses } from '../../runtime/launcher/child.mjs';
import { portalEnvironment } from '../../runtime/launcher/environment.mjs';
import { extractPackage } from '../../runtime/launcher/extract.mjs';
import { runLauncher } from '../../runtime/launcher/launcher.mjs';
import { emptyState, readState, withActive, withBlocked, writeState } from '../../runtime/launcher/state.mjs';
import { updateSupport } from '../../runtime/launcher/support.mjs';
import { launcherTimes } from '../../runtime/launcher/trial.mjs';
import { serverDeskRoot } from '../support/paths.mjs';
import { portalInstallation, portalManifestOf, signedRecord, tarMissing, testKeys } from '../support/portal-packages.mjs';

const needsTar = { skip: tarMissing };
const windows = process.platform === 'win32';
const fast = { databaseRetry: 20, databaseAttempt: 20_000, databaseLimit: 60_000, readyRetry: 50, readyAttempt: 2_000, readyLimit: 30_000, stopLimit: 5_000 };

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}
async function until(condition, label) {
  for (const end = Date.now() + 30_000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 25))) {
    const value = await condition();
    if (value) return value;
  }
  throw new Error(`Timed out: ${label}`);
}

/** Runs the launcher in this process. `answer` waits for the label of the app that listens. */
async function launch(installation, { times = {}, env = {}, ...options } = {}) {
  const port = await freePort(), logs = [], signals = new EventEmitter();
  const done = runLauncher({
    env: { ...installation.env, PORT: String(port), ...env }, imageDirectory: installation.imageDirectory, runDirectory: installation.runDirectory, signals,
    times: { ...fast, ...times }, device: installation.device, facts: installation.facts, port, log: line => logs.push(line), stdio: ['ignore', 'inherit', 'inherit', 'ipc'], ...options,
  });
  let ended = false;
  done.finally(() => { ended = true; }).catch(() => {});
  const get = async url => { try { return await (await fetch(`http://127.0.0.1:${port}${url}`, { headers: { Connection: 'close' } })).text(); } catch { return null; } };
  return {
    logs, signals, port, done, get,
    answer: () => until(async () => ended ? `ended: ${logs.join(' / ')}` : get('/'), 'the app answers'),
    /** Waits until this version is the active one in the state file. */
    active: version => until(async () => { try { return (await installation.state()).active === version; } catch { return false; } }, `${version} is active`),
    async exit(code = 0) { await get(`/exit/${code}`); return done; },
  };
}

/** Runs the test with an installation that is removed at the end. */
const withInstallation = (options, run) => async t => {
  const installation = await portalInstallation(options);
  try { await run(installation, t); } finally { await installation.remove(); }
};

test('the time limits are the ones of the specification', () => {
  assert.deepEqual([launcherTimes.databaseRetry, launcherTimes.databaseLimit, launcherTimes.readyLimit], [5_000, 300_000, 180_000]);
});

test('without a package the image runs as a child with its command, its exit code and an IPC channel', withInstallation({}, async installation => {
  await rm(installation.updateDirectory, { recursive: true });
  const run = await launch(installation, { env: { SERVERDESK_IMAGE_BUILT: '2026-12-01T10:00:00Z' } });
  assert.equal(await run.answer(), 'image');
  const [app] = await installation.recorded();
  assert.deepEqual([path.basename(app.cwd), app.ppid, app.ipc, app.started, app.args], ['app', process.pid, 'function', true, ['--import', './runtime/startup.mjs']]);
  assert.deepEqual([app.env.SERVERDESK_VERSION, app.env.SERVERDESK_IMAGE_VERSION, app.env.SERVERDESK_LAUNCHER, app.env.SERVERDESK_SELF_UPDATE, app.env.SERVERDESK_IMAGE_BUILT, app.env.PORTAL_UPDATE_DIRECTORY],
    ['1.0.0', '1.0.0', '1', 'supported', '2026-12-01T10:00:00Z', installation.updateDirectory]);
  assert.deepEqual(run.logs, ['Starting version 1.0.0 from the image. The store has no package to start.']);
  assert.ok((await stat(path.join(installation.updateDirectory, 'packages'))).isDirectory(), 'the launcher creates the store');
  if (!windows) for (const name of ['', 'packages']) assert.equal((await stat(path.join(installation.updateDirectory, name))).mode & 0o777, 0o700);
  assert.equal(existsSync(installation.stateFile), false, 'nothing to store');
  assert.equal(await run.exit(5), 5, 'the exit code of the app');
}));

test('an app that crashes and an app that cannot start end the launcher', withInstallation({ image: { mode: 'exit' } }, async installation => {
  assert.equal(await (await launch(installation)).done, 3);
  // A missing app folder: the process cannot start.
  const missing = await launch(installation, { imageDirectory: installation.at('nothing') });
  assert.equal(await missing.done, 1);
  assert.match(missing.logs.at(-1), /^The portal could not start: /);
}));

test('SIGTERM and SIGINT go to the app, and the launcher waits for its end and removes its handlers', withInstallation({}, async installation => {
  for (const [signal, number] of [['SIGTERM', 15], ['SIGINT', 2]]) {
    const run = await launch(installation);
    assert.equal(await run.answer(), 'image');
    run.signals.emit(signal);
    assert.equal(await run.done, windows ? 128 + number : 7, 'its own exit code, or 128 and the signal');
    assert.deepEqual([run.signals.listenerCount('SIGTERM'), run.signals.listenerCount('SIGINT')], [0, 0]);
  }
}));

test('main.mjs starts the image version as a real process and forwards SIGTERM', { skip: windows && 'Windows has no SIGTERM' }, withInstallation({}, async installation => {
  await cp(path.join(serverDeskRoot, 'runtime'), path.join(installation.imageDirectory, 'runtime'), { recursive: true, filter: source => !source.endsWith('startup.mjs') });
  const port = await freePort();
  const child = spawn(process.execPath, ['runtime/launcher/main.mjs'], { cwd: installation.imageDirectory, env: { ...installation.env, SERVERDESK_VERSION: 'dev', PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  const ended = new Promise(resolve => child.on('close', code => resolve(code)));
  await until(async () => { try { return (await fetch(`http://127.0.0.1:${port}/`)).status; } catch { return null; } }, 'the app answers');
  assert.equal((await installation.recorded())[0].ppid, child.pid);
  child.kill('SIGTERM');
  assert.equal(await ended, 7);
  assert.equal(output, 'ServerDesk: Starting version dev from the image. This installation does not use update packages (devBuild).\n');
}));

test('the support decision has five reasons in a fixed order', withInstallation({}, async installation => {
  const { env, device, updateDirectory } = installation;
  const reason = (changes, options = {}) => updateSupport({ env: { ...env, ...changes }, device, ...options });
  assert.deepEqual(reason({}), { supported: true, reason: 'supported', directory: updateDirectory });
  const file = installation.at('file');
  await writeFile(file, '');
  // Each row also has every later reason, so the order counts.
  const rows = [
    ['disabled', { PORTAL_SELF_UPDATE: 'off', CONTAINER_APP_NAME: 'app', SERVERDESK_VERSION: 'dev', PORTAL_UPDATE_DIRECTORY: '' }],
    ['disabled', { PORTAL_SELF_UPDATE: ' OFF ' }],
    ['azure', { CONTAINER_APP_NAME: 'app', SERVERDESK_VERSION: 'dev', PORTAL_UPDATE_DIRECTORY: '' }],
    ...['dev', 'edge-0123abc', 'dev-0123abc', '1.0', '1.0.0-dev.0123abc', '', undefined].map(value => ['devBuild', { SERVERDESK_VERSION: value, PORTAL_UPDATE_DIRECTORY: '' }]),
    ['noDirectory', { PORTAL_UPDATE_DIRECTORY: '' }], ['noDirectory', { PORTAL_UPDATE_DIRECTORY: undefined }],
    ['noDirectory', { PORTAL_UPDATE_DIRECTORY: file }], ['noDirectory', { PORTAL_UPDATE_DIRECTORY: path.join(file, 'below') }],
    ['noPersistentData', {}],
  ];
  for (const [expected, changes] of rows) {
    assert.deepEqual(reason(changes, { device: () => 1, create: true }), { supported: false, reason: expected, directory: null }, `${expected} ${JSON.stringify(changes)}`);
  }
  assert.equal(reason({ PORTAL_SELF_UPDATE: 'on' }).supported, true, 'only off turns it off');
  // Only the launcher creates the store.
  const fresh = path.join(installation.at('fresh'), 'portal');
  const other = { device: entry => entry === fresh ? 2 : 1 };
  assert.equal(reason({ PORTAL_UPDATE_DIRECTORY: fresh }, other).reason, 'noDirectory');
  assert.equal(existsSync(installation.at('fresh')), false);
  assert.equal(reason({ PORTAL_UPDATE_DIRECTORY: fresh }, { ...other, create: true }).supported, true);
  // A folder that refuses new entries must not stop the start.
  if (process.platform === 'linux') assert.equal(updateSupport({ env: { ...env, PORTAL_UPDATE_DIRECTORY: '/proc/serverdesk' }, create: true }).reason, 'noDirectory');
}));

test('each reason against packages starts the image and ignores a valid package', needsTar, withInstallation({}, async installation => {
  await installation.add('1.1.0');
  for (const [reason, env, options] of [
    ['disabled', { PORTAL_SELF_UPDATE: 'off' }, {}], ['azure', { CONTAINER_APP_NAME: 'app' }, {}], ['devBuild', { SERVERDESK_VERSION: 'dev' }, {}],
    ['noDirectory', { PORTAL_UPDATE_DIRECTORY: '' }, {}], ['noPersistentData', {}, { device: () => 1 }],
  ]) {
    const run = await launch(installation, { env, ...options });
    assert.equal(await run.answer(), 'image', reason);
    const app = (await installation.recorded()).at(-1), version = env.SERVERDESK_VERSION ?? '1.0.0';
    assert.deepEqual([app.env.SERVERDESK_SELF_UPDATE, app.env.SERVERDESK_VERSION, app.env.SERVERDESK_IMAGE_VERSION, app.env.SERVERDESK_LAUNCHER], [reason, version, version, '1']);
    assert.deepEqual(run.logs, [`Starting version ${version} from the image. This installation does not use update packages (${reason}).`]);
    await run.exit();
  }
  assert.equal(existsSync(installation.stateFile), false);
}));

test('a relative path variable means a path below the image, also for a package', () => {
  const imageDirectory = path.resolve('/image');
  assert.deepEqual(portalEnvironment({ env: { OBJECT_STORAGE_PATH: 'objects', BACKUP_DIRECTORY: '', OTHER: 'x' }, imageDirectory, version: '1.1.0', selfUpdate: 'supported' }), {
    OBJECT_STORAGE_PATH: path.join(imageDirectory, 'objects'), BACKUP_DIRECTORY: '', OTHER: 'x',
    SERVERDESK_VERSION: '1.1.0', SERVERDESK_IMAGE_VERSION: 'dev', SERVERDESK_LAUNCHER: '1', SERVERDESK_SELF_UPDATE: 'supported',
  });
});

test('the highest valid package gets a trial, becomes active and then starts without a trial', needsTar, withInstallation({}, async installation => {
  for (const version of ['1.9.0', '1.10.0']) await installation.add(version);
  const leftover = path.join(installation.runDirectory, 'app', 'old');
  await mkdir(leftover, { recursive: true });
  const first = await launch(installation);
  assert.equal(await first.answer(), '1.10.0', 'the order is numeric');
  await first.active('1.10.0');
  assert.deepEqual(await installation.state(), { schema: 1, active: '1.10.0', blocked: {}, pending: null });
  if (!windows) assert.equal((await stat(installation.stateFile)).mode & 0o777, 0o600);
  const [check, app] = await installation.recorded();
  assert.deepEqual([check.kind, check.label, check.args, check.version, check.launcher], ['selfhost', '1.10.0', ['migrate', '--check'], '1.10.0', '1']);
  assert.equal(path.basename(path.dirname(app.cwd)), 'app');
  assert.equal(path.basename(path.dirname(path.dirname(app.cwd))), 'run', 'it runs in the run directory');
  assert.deepEqual([app.ipc, app.started, app.args, app.env.SERVERDESK_VERSION, app.env.SERVERDESK_IMAGE_VERSION, app.env.SERVERDESK_SELF_UPDATE],
    ['function', true, ['--import', './runtime/startup.mjs'], '1.10.0', '1.0.0', 'supported']);
  assert.equal(existsSync(leftover), false, 'the folder of an earlier start is removed');
  assert.deepEqual(await readdir(path.join(installation.runDirectory, 'app')), [path.basename(app.cwd)], 'only the extracted folder, no copy of the archive');
  assert.deepEqual(first.logs, ['Starting version 1.10.0 from a package. This is its first start, and it must be ready within 30 seconds.', 'Version 1.10.0 is ready and is now the active version.']);
  assert.equal(await first.exit(9), 9, 'a crash after it was ready ends the container');
  assert.deepEqual((await installation.state()).blocked, {}, 'and blocks nothing');

  const second = await launch(installation);
  assert.equal(await second.answer(), '1.10.0');
  assert.deepEqual(second.logs, ['Starting version 1.10.0 from a package.']);
  const entries = await installation.recorded();
  assert.equal(entries.length, 3, 'no database check for the active version');
  assert.deepEqual(await readdir(path.join(installation.runDirectory, 'app')), [path.basename(entries[2].cwd)]);
  assert.notEqual(entries[2].cwd, app.cwd, 'it is extracted again into a new folder');
  await second.exit();
}));

test('every package that fails a check is ignored with one line, stays in the store and is never extracted', needsTar, withInstallation({ version: '1.5.0' }, async (installation, t) => {
  const { add, folderOf } = installation;
  await add('1.4.9');
  await add('1.5.0');
  await add('1.6.0', {}, { privateKey: testKeys().privateKey });
  await add('1.6.1', {}, { manifest: { platform: 'linux-arm64' } });
  await add('1.6.2', {}, { manifest: { node: '24' } });
  await add('1.6.3', {}, { manifest: { baseLevel: 2 } });
  await add('1.6.4', {}, { manifest: { extra: true } });
  const changed = await add('1.6.5');
  const bytes = await readFile(changed.archive);
  bytes[bytes.length >> 1] ^= 1;
  await writeFile(changed.archive, bytes);
  const longer = await add('1.6.6');
  await writeFile(longer.archive, Buffer.concat([await readFile(longer.archive), Buffer.from('x')]));
  await rm((await add('1.6.7')).archive);
  const folder = await add('1.6.8');
  await rm(folder.record);
  await mkdir(folder.record);
  await add('1.7.0');
  await installation.setState({ blocked: { '1.7.0': { reason: 'startFailed', at: '2026-12-01T10:00:00.000Z' } } });
  const partial = await add('1.7.1');
  await rename(partial.record, `${partial.record}.part`);
  await writeFile((await add('1.7.2')).record, ' '.repeat(16 * 1024 + 1));
  // The files of another version, renamed into the folder of a higher one.
  await cp(folderOf('1.5.0'), folderOf('9.0.0'), { recursive: true });
  for (const name of await readdir(folderOf('9.0.0'))) await rename(path.join(folderOf('9.0.0'), name), path.join(folderOf('9.0.0'), name.replace('1.5.0', '9.0.0')));
  await mkdir(folderOf('01.8.0'));
  await mkdir(folderOf('download'));
  await writeFile(folderOf('1.8.1'), 'a file');
  const expected = {
    '01.8.0': 'nameInvalid', '1.4.9': 'notNewer', '1.5.0': 'notNewer', '1.6.0': 'signatureInvalid', '1.6.1': 'manifestInvalid', '1.6.2': 'node', '1.6.3': 'baseLevel', '1.6.4': 'manifestInvalid',
    '1.6.5': 'hashMismatch', '1.6.6': 'hashMismatch', '1.6.7': 'fileInvalid', '1.6.8': 'fileInvalid', '1.7.0': 'blocked', '1.7.1': 'fileInvalid', '1.7.2': 'manifestInvalid', '1.8.1': 'notAFolder',
    '9.0.0': 'manifestInvalid', download: 'nameInvalid',
  };
  // A link in the place of the archive, of the record and of the whole folder.
  for (const [version, source, kind, reason] of [['1.6.9', 'archive', 'file', 'fileInvalid'], ['1.6.10', 'record', 'file', 'fileInvalid'], ['1.6.11', 'folder', windows ? 'junction' : 'dir', 'notAFolder']]) {
    const entry = { ...await add(version), folder: folderOf(version) }[source], outside = installation.at(`outside-${version}`);
    await rename(entry, outside);
    try {
      await symlink(outside, entry, kind);
      expected[version] = reason;
    } catch (error) {
      if (error?.code !== 'EPERM') throw error;
      t.diagnostic(`The link of ${version} is not checked: creating it needs more rights here.`);
      await rm(folderOf(version), { recursive: true, force: true });
    }
  }
  if (!windows) {
    await mkdir(folderOf('line\nbreak'));
    expected['line\\nbreak'] = 'nameInvalid';
  }
  const stored = async () => (await readdir(path.join(installation.updateDirectory, 'packages'))).sort(), before = await stored();
  const run = await launch(installation);
  assert.equal(await run.answer(), 'image');
  const lines = run.logs.slice(0, -1), found = Object.fromEntries(lines.map(line => /^The package (.+?) is ignored \((\w+)\): ./.exec(line).slice(1, 3)));
  assert.deepEqual(found, expected);
  assert.equal(lines.length, Object.keys(expected).length, 'one line for each entry');
  assert.ok(run.logs.every(line => !line.includes('\n')), 'a name from the volume stays on its line');
  assert.match(run.logs.at(-1), /^Starting version 1\.5\.0 from the image\. Skipped: .* and \d+ more\.$/);
  assert.deepEqual(await stored(), before, 'nothing is deleted');
  assert.equal(existsSync(path.join(installation.runDirectory, 'app')), false, 'nothing is extracted');
  assert.deepEqual((await installation.recorded()).map(entry => entry.label), ['image'], 'nothing of a package runs');
  await run.exit();
}));

const normalUser = !windows && process.getuid() !== 0;
test('a package that this user cannot read is ignored as unreadable, and the next version starts', { skip: tarMissing || (!normalUser && 'this needs a normal user on Linux') }, withInstallation({}, async installation => {
  await installation.add('1.1.0');
  await installation.add('1.2.0');
  await chmod(installation.folderOf('1.2.0'), 0);
  try {
    const run = await launch(installation);
    assert.equal(await run.answer(), '1.1.0');
    assert.match(run.logs[0], /^The package 1\.2\.0 is ignored \(unreadable\): EACCES/);
    await run.active('1.1.0');
    assert.deepEqual((await installation.state()).blocked, {});
    await run.exit();
  } finally { await chmod(installation.folderOf('1.2.0'), 0o700); }
}));

test('a package for another platform is ignored', needsTar, withInstallation({}, async installation => {
  await installation.add('1.1.0');
  const run = await launch(installation, { facts: { ...installation.facts, platform: 'linux-arm64' } });
  assert.equal(await run.answer(), 'image');
  assert.match(run.logs[0], /^The package 1\.1\.0 is ignored \(platform\): it is for linux-x64, and this is linux-arm64/);
  await run.exit();
}));

test('a package with a lower base level starts, and image and createdAt do not matter', needsTar, withInstallation({}, async installation => {
  await installation.add('1.1.0', {}, { manifest: { baseLevel: 2, createdAt: '2099-01-01T00:00:00.000Z', image: { name: 'registry.example/other/portal', digest: `sha256:${'a'.repeat(64)}` } } });
  const run = await launch(installation, { facts: { ...installation.facts, baseLevel: 3 } });
  assert.equal(await run.answer(), '1.1.0');
  await run.active('1.1.0');
  await run.exit();
}));

test('after an image update, the image wins over an active package at or below it', needsTar, withInstallation({ version: '1.2.0' }, async installation => {
  for (const version of ['1.1.0', '1.2.0']) await installation.add(version);
  await installation.setState({ active: '1.2.0' });
  const run = await launch(installation);
  assert.equal(await run.answer(), 'image');
  assert.equal(run.logs.at(-1), 'Starting version 1.2.0 from the image. Skipped: 1.1.0 (notNewer), 1.2.0 (notNewer).');
  await run.exit();
  assert.equal((await installation.state()).active, '1.2.0', 'the state stays');
}));

test('a trial that ends early is blocked, and the next lower version starts in the same process', needsTar, withInstallation({}, async installation => {
  await installation.setState({ active: '1.1.0', pending: { keep: true } });
  await installation.add('1.1.0');
  await installation.add('1.2.0', { mode: 'exit' });
  const run = await launch(installation);
  assert.equal(await run.answer(), '1.1.0');
  const state = await installation.state();
  assert.deepEqual([state.active, Object.keys(state.blocked), state.blocked['1.2.0'].reason, state.pending], ['1.1.0', ['1.2.0'], 'startFailed', { keep: true }]);
  assert.equal(new Date(state.blocked['1.2.0'].at).toISOString(), state.blocked['1.2.0'].at);
  assert.deepEqual(run.logs.slice(1), ['Version 1.2.0 ended before it was ready. It is blocked (startFailed).', 'Starting version 1.1.0 from a package. Skipped: 1.2.0 (startFailed).']);
  assert.deepEqual((await installation.recorded()).map(entry => [entry.kind, entry.label]), [['selfhost', '1.2.0'], ['app', '1.2.0'], ['app', '1.1.0']]);
  assert.equal((await readdir(path.join(installation.runDirectory, 'app'))).length, 1, 'the folder of the failed version is removed');
  await run.exit();
  const again = await launch(installation);
  assert.equal(await again.answer(), '1.1.0');
  assert.match(again.logs[0], /^The package 1\.2\.0 is ignored \(blocked\)/);
  await again.exit();
}));

test('a trial that never becomes ready is stopped and blocked; without another package the image starts', needsTar, withInstallation({}, async installation => {
  await installation.add('1.1.0', { mode: 'never' });
  const run = await launch(installation, { times: { readyLimit: 1_500 } });
  await until(async () => await run.get('/') === 'image', 'the image answers');
  const state = await installation.state();
  assert.deepEqual([state.active, Object.keys(state.blocked), state.blocked['1.1.0'].reason], [null, ['1.1.0'], 'startFailed']);
  assert.equal(run.logs[1], 'Version 1.1.0 did not become ready in time. It is blocked (startFailed).');
  const trial = (await installation.recorded()).find(entry => entry.kind === 'app' && entry.label === '1.1.0');
  if (trial) assert.throws(() => process.kill(trial.pid, 0), { code: 'ESRCH' }, 'the trial process is gone');
  await run.exit();
}));

test('a package with pending migrations does not start and is not blocked; the next version or the image starts', needsTar, withInstallation({}, async installation => {
  await installation.add('1.3.0', { codes: [3], pending: ['0001_next.sql'] });
  // Exit code 4 with a pending migration also needs the update sequence; without one, the version starts.
  await installation.add('1.2.0', { codes: [4], pending: ['0001_next.sql'] });
  const image = await launch(installation);
  assert.equal(await image.answer(), 'image');
  assert.deepEqual(image.logs, [
    'The package 1.3.0 needs the update sequence, because the database needs an update first. It does not start.',
    'The package 1.2.0 needs the update sequence, because the database needs an update first. It does not start.',
    'Starting version 1.0.0 from the image. Skipped: 1.3.0 (updateNeeded), 1.2.0 (updateNeeded).',
  ]);
  assert.equal(existsSync(installation.stateFile), false);
  await image.exit();
  await installation.add('1.1.0', { codes: [4] });
  const lower = await launch(installation);
  assert.equal(await lower.answer(), '1.1.0');
  await lower.active('1.1.0');
  assert.deepEqual((await installation.state()).blocked, {});
  await lower.exit();
}));

test('a database that answers later only delays the trial', needsTar, withInstallation({}, async installation => {
  await installation.add('1.1.0', { codes: [1, 1, 0] });
  const run = await launch(installation);
  assert.equal(await run.answer(), '1.1.0');
  assert.equal((await installation.recorded()).filter(entry => entry.kind === 'selfhost').length, 3);
  assert.equal(run.logs.filter(line => line.includes('has no result yet')).length, 1, 'one line, not one for each attempt');
  assert.match(run.logs[0], /ECONNREFUSED/);
  await run.active('1.1.0');
  await run.exit();
}));

test('a database that does not answer starts the active version, else the image, and blocks nothing', needsTar, withInstallation({}, async installation => {
  await installation.add('1.3.0', { codes: [1] });
  await installation.add('1.2.0');
  const times = { databaseLimit: 1_000, databaseRetry: 100 };
  const image = await launch(installation, { times });
  assert.equal(await image.answer(), 'image');
  assert.equal(existsSync(installation.stateFile), false);
  assert.ok((await installation.recorded()).every(entry => entry.label !== '1.2.0'), 'no trial of another version without a database');
  await image.exit();
  await installation.add('1.1.0');
  await installation.setState({ active: '1.1.0' });
  const active = await launch(installation, { times });
  assert.equal(await active.answer(), '1.1.0');
  assert.deepEqual([(await installation.state()).active, (await installation.state()).blocked], ['1.1.0', {}]);
  assert.equal(active.logs.at(-1), 'Starting version 1.1.0 from a package. Skipped: 1.3.0 (databaseUnanswered).');
  await active.exit();
}));

test('a stop signal during the database check or the trial ends the launcher and blocks nothing', needsTar, withInstallation({}, async installation => {
  await installation.add('1.1.0', { codes: [1] });
  const checking = await launch(installation, { times: { databaseRetry: 20_000 } });
  await until(() => checking.logs.length, 'the first failed check');
  checking.signals.emit('SIGTERM');
  assert.equal(await checking.done, 143);
  await installation.add('1.2.0', { mode: 'never' });
  const trial = await launch(installation);
  assert.equal(await trial.answer(), '1.2.0');
  trial.signals.emit('SIGTERM');
  assert.equal(await trial.done, windows ? 143 : 7);
  assert.equal(existsSync(installation.stateFile), false);
  assert.ok((await installation.recorded()).every(entry => entry.label !== 'image'), 'nothing else starts');
}));

test('errors of the package handling are logged and end in a lower version or the image', needsTar, withInstallation({}, async installation => {
  await installation.add('1.1.0');
  // The run directory is a file: nothing can be extracted.
  const noFolder = installation.at('run-file');
  await writeFile(noFolder, '');
  const extraction = await launch(installation, { runDirectory: noFolder });
  assert.equal(await extraction.answer(), 'image');
  assert.match(extraction.logs[0], /^The package 1\.1\.0 could not be extracted: /);
  assert.equal(extraction.logs.at(-1), 'Starting version 1.0.0 from the image. Skipped: 1.1.0 (extractFailed).');
  await extraction.exit();
  // The image has no readable key file.
  const facts = await launch(installation, { facts: undefined });
  assert.equal(await facts.answer(), 'image');
  assert.match(facts.logs[0], /^The update packages cannot be used: .*release-publisher\.json/);
  await facts.exit();
  // A signed archive that tar cannot read.
  const files = await installation.add('1.2.0'), broken = Buffer.from('this is not a gzip file');
  await writeFile(files.archive, broken);
  await writeFile(files.record, JSON.stringify(signedRecord(portalManifestOf('1.2.0', broken), '1.2.0', installation.keys.privateKey)));
  const tar = await launch(installation);
  assert.equal(await tar.answer(), '1.1.0');
  assert.match(tar.logs[0], /^The package 1\.2\.0 could not be extracted: tar could not extract the package 1\.2\.0: ./);
  await tar.active('1.1.0');
  await tar.exit();
  assert.deepEqual((await installation.state()).blocked, {}, 'an extraction error blocks nothing');
}));

test('a state file that cannot be written does not stop the version that is ready', needsTar, withInstallation({}, async installation => {
  await installation.add('1.1.0', { codes: [1, 0] });
  const run = await launch(installation, { times: { databaseRetry: 1_500 } });
  await until(() => run.logs.length, 'the launcher has read the state and waits for the database');
  // A folder in the place of the state file makes the rename fail.
  await mkdir(path.join(installation.stateFile, 'inside'), { recursive: true });
  await until(() => run.logs.some(line => line.startsWith('The state file could not be written: ')), 'the error is logged');
  assert.equal(await run.get('/'), '1.1.0');
  assert.deepEqual((await readdir(installation.updateDirectory)).filter(name => name.endsWith('.tmp')), [], 'no temporary file stays');
  await run.exit();
}));

test('the extraction uses only bytes that match the manifest, also when the archive changes after the check', needsTar, withInstallation({}, async installation => {
  const files = await installation.add('1.1.0');
  const selected = await checkPackage({ directory: installation.updateDirectory, name: '1.1.0', facts: installation.facts, blocked: {} });
  const bytes = await readFile(files.archive);
  bytes[bytes.length - 1] ^= 1;
  await writeFile(files.archive, bytes);
  const processes = createProcesses(new EventEmitter());
  await assert.rejects(extractPackage({ package: selected, runDirectory: installation.runDirectory, folder: 'app', processes }), { reason: 'hashMismatch' });
  assert.deepEqual(await readdir(path.join(installation.runDirectory, 'app')), [], 'no folder and no copy stays');
}));

test('a broken state file counts as empty and is kept as state.json.bad', needsTar, withInstallation({}, async installation => {
  await installation.add('1.1.0');
  for (const content of ['{ not json', '[]', '{"schema":2,"active":null,"blocked":{}}', '{"schema":1,"active":"../1.1.0","blocked":{}}', '{"schema":1,"active":null,"blocked":{"x":{}}}', '{"schema":1,"active":null}']) {
    await writeFile(installation.stateFile, content);
    const logs = [], log = line => logs.push(line);
    assert.deepEqual(await readState(installation.updateDirectory, { log }), emptyState(), content);
    assert.equal(await readFile(installation.stateFile, 'utf8'), content, 'a reader changes nothing');
    assert.deepEqual(await readState(installation.updateDirectory, { keep: true, log }), emptyState());
    assert.equal(await readFile(`${installation.stateFile}.bad`, 'utf8'), content);
    assert.equal(existsSync(installation.stateFile), false);
    assert.ok(logs.length === 2 && logs.every(line => line.includes('It counts as empty.')), logs.join());
  }
  await mkdir(installation.stateFile);
  const run = await launch(installation);
  assert.equal(await run.answer(), '1.1.0');
  assert.ok(run.logs[0].includes('is not a regular file'), run.logs[0]);
  assert.ok((await stat(`${installation.stateFile}.bad`)).isDirectory(), 'also when it is no file');
  await run.active('1.1.0');
  await run.exit();
}));

test('the state file is written with a temporary file and a rename and keeps every field', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'serverdesk-state-'));
  try {
    assert.deepEqual(await readState(directory), emptyState());
    await writeState(directory, withBlocked(withActive({ ...emptyState(), pending: { phase: 'x' } }, '1.2.0'), '1.3.0', 'startFailed', Date.UTC(2026, 11, 1)));
    assert.deepEqual(await readdir(directory), ['state.json']);
    assert.deepEqual(await readState(directory), { schema: 1, active: '1.2.0', blocked: { '1.3.0': { reason: 'startFailed', at: '2026-12-01T00:00:00.000Z' } }, pending: { phase: 'x' } });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('the launcher uses only Node built-ins and files of runtime/', async () => {
  const runtime = path.join(serverDeskRoot, 'runtime'), folder = path.join(runtime, 'launcher');
  const seen = new Set(), queue = (await readdir(folder)).map(name => path.join(folder, name));
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, specifier] of (await readFile(file, 'utf8')).matchAll(/(?:^import[^'"]*|\bimport\s*\(\s*)['"]([^'"]+)['"]/gm)) {
      if (specifier.startsWith('node:')) continue;
      assert.ok(specifier.startsWith('.'), `${file} imports ${specifier}`);
      const target = path.resolve(path.dirname(file), specifier);
      assert.ok(target.startsWith(runtime + path.sep), `${file} imports ${specifier}`);
      queue.push(target);
    }
  }
  assert.ok(seen.size > 12, 'the support decision, the store, the checks, the selection and the rest are separate modules');
});
