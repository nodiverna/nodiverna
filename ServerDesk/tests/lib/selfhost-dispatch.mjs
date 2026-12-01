// selfhost.mjs of the image runs its commands with the active update package
// (runtime/launcher/dispatch.mjs): the same arguments, working directory and
// output, its exit code, a temporary folder that is removed, no second
// dispatch, and the image version when packages are not supported, none is active
// or a check refuses the active one. When a valid one cannot be used, only
// migrate and backup use the image version, and every other command stops. A
// copy of the real selfhost.mjs proves that
// every command except secrets asks the dispatch first. Synthetic trees and a
// throwaway key; the tests with a package need tar and skip with a message without it.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import fsPromises, { chmod, cp, mkdir, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { dispatchCommand, imageFallbackCommands } from '../../runtime/launcher/dispatch.mjs';
import { serverDeskRoot } from '../support/paths.mjs';
import { portalInstallation, portalManifestOf, signedRecord, tarMissing } from '../support/portal-packages.mjs';

const needsTar = { skip: tarMissing };
const windows = process.platform === 'win32';
const withInstallation = run => async t => {
  const installation = await portalInstallation();
  try { await run(installation, t); } finally { await installation.remove(); }
};

/**
 * A command line in its own process, like selfhost.mjs of the image: it prints
 * "image runs it" when the dispatch returns null.
 */
async function commandLine(installation) {
  const script = installation.at('command.mjs'), { imageDirectory, runDirectory, facts, updateDirectory } = installation;
  await writeFile(script, `
    import { dispatchCommand } from ${JSON.stringify(pathToFileURL(path.join(serverDeskRoot, 'runtime', 'launcher', 'dispatch.mjs')).href)};
    const options = ${JSON.stringify({ imageDirectory, runDirectory, facts })};
    const code = await dispatchCommand({ args: process.argv.slice(2), ...options, device: file => file === ${JSON.stringify(updateDirectory)} && !process.env.SAME_DEVICE ? 2 : 1 });
    if (code === null) console.log('image runs it'); else process.exitCode = code;
  `);
  const cwd = installation.at('working');
  await mkdir(cwd, { recursive: true });
  return {
    cwd, script,
    run: (args, env = {}) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', env: { ...installation.env, ...env } }),
  };
}

test('the active package runs the command with the same arguments, working directory, output and exit code', needsTar, withInstallation(async installation => {
  for (const version of ['1.1.0', '1.2.0']) await installation.add(version);
  await installation.setState({ active: '1.1.0' });
  const state = await readFile(installation.stateFile, 'utf8'), { cwd, run } = await commandLine(installation);
  const args = ['import-release', './folder with spaces', '--flag', '"quoted"', '$HOME', ''];
  const result = run(args);
  assert.deepEqual([result.status, result.stdout, result.stderr], [23, 'output of 1.1.0\n', 'error output of 1.1.0\n'], 'the active version, not the highest one');
  const [call, ...rest] = await installation.recorded();
  assert.deepEqual([call.args, rest.length, call.version, call.launcher], [args, 0, '1.1.0', '1']);
  assert.equal(await realpath(call.cwd), await realpath(cwd));
  assert.equal(path.basename(path.dirname(path.dirname(path.dirname(call.file)))), 'tools', 'not the folder of the running app');
  assert.equal(existsSync(call.file), false, 'the temporary folder is removed');
  assert.deepEqual(await readdir(path.join(installation.runDirectory, 'tools')), [], 'no folder and no copy stays');
  assert.equal(await readFile(installation.stateFile, 'utf8'), state, 'the state file does not change');
}));

test('a process of the launcher or of a dispatch never dispatches again', needsTar, withInstallation(async installation => {
  await installation.add('1.1.0');
  await installation.setState({ active: '1.1.0' });
  const { run, script } = await commandLine(installation);
  const result = run(['migrate'], { SERVERDESK_LAUNCHER: '1' });
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, 'image runs it\n', '']);
  assert.deepEqual(await installation.recorded(), []);
  // The package itself asks the dispatch, as the real selfhost.mjs does: it runs the command itself.
  await installation.add('1.2.0', { files: { 'scripts/selfhost.mjs': `import ${JSON.stringify(pathToFileURL(script).href)};\n` } });
  await installation.setState({ active: '1.2.0' });
  const nested = run(['migrate']);
  assert.deepEqual([nested.status, nested.stdout, nested.stderr], [0, 'image runs it\n', '']);
}));

test('the image runs the command when packages are not supported or none is active', needsTar, withInstallation(async installation => {
  await installation.add('1.1.0');
  const { run } = await commandLine(installation);
  const image = (env, label) => assert.deepEqual((({ status, stdout, stderr }) => [status, stdout, stderr])(run(['migrate'], env)), [0, 'image runs it\n', ''], label);
  image({}, 'no state file');
  await installation.setState({});
  image({}, 'no active version');
  await installation.setState({ active: '1.1.0' });
  for (const env of [{ PORTAL_SELF_UPDATE: 'off' }, { CONTAINER_APP_NAME: 'app' }, { SERVERDESK_VERSION: 'dev' }, { PORTAL_UPDATE_DIRECTORY: '' }, { SAME_DEVICE: '1' }]) image(env, JSON.stringify(env));
  // A missing store is not created: this process may run as another user.
  const missing = installation.at('missing');
  image({ PORTAL_UPDATE_DIRECTORY: missing }, 'no store');
  assert.equal(existsSync(missing), false);
  assert.deepEqual(await installation.recorded(), []);
}));

/** One line on stderr, and the image version runs the command. */
function imageRuns(result, reason, label = reason) {
  assert.deepEqual([result.status, result.stdout], [0, 'image runs it\n'], label);
  assert.match(result.stderr, new RegExp(`^ServerDesk: The package \\S+ is not used for this command \\(${reason}\\): .+[^.]\\. The image version 1\\.0\\.0 runs it\\.\\n$`), label);
}
/** Exit code 1 and one line on stderr: neither the image version nor the package ran. */
function stopped(result, reason, label = reason) {
  assert.deepEqual([result.status, result.stdout], [1, ''], label);
  assert.match(result.stderr, new RegExp(`^ServerDesk: The active package 1\\.1\\.0 cannot be used for this command \\(${reason}\\): .+[^.]\\. The command did not run\\.\\n$`), label);
}
const restore = ['restore', '--input', 'x', '--replace'];
const stoppingCommands = [restore, ['maintenance'], ['rewrap-secrets'], ['reset-totp', '--confirm'], ['bootstrap-owner', '--username', 'admin'], ['import-release', './folder'], ['new-command', 'migrate'], ['toString']];
const fallbackCommands = [['migrate'], ['migrate', '--check'], ['migrate', '--skip-backup'], ['backup'], ['backup', '--output', 'restore']];

test('a check that refuses the active package leaves every command to the image version', needsTar, withInstallation(async installation => {
  const files = await installation.add('1.1.0');
  await installation.setState({ active: '1.1.0' });
  const { run } = await commandLine(installation);
  const refused = reason => { for (const args of [restore, ['maintenance'], ['migrate']]) imageRuns(run(args), reason, `${reason}: ${args.join(' ')}`); };
  const archive = await readFile(files.archive);
  await writeFile(files.archive, Buffer.concat([archive, Buffer.from('x')]));
  refused('hashMismatch');
  await writeFile(files.archive, archive);
  await installation.setState({ active: '1.1.0', blocked: { '1.1.0': { reason: 'startFailed', at: '2026-12-01T10:00:00.000Z' } } });
  refused('blocked');
  await installation.add('1.0.0');
  await installation.setState({ active: '1.0.0' });
  refused('notNewer');
  await installation.setState({ active: '1.5.0' });
  refused('notAFolder');
  assert.deepEqual(await installation.recorded(), [], 'nothing of a package ran');
  assert.equal(existsSync(path.join(installation.runDirectory, 'tools')), false, 'nothing was extracted');
  // A broken state file counts as empty, and the command line only reads it.
  await writeFile(installation.stateFile, '{');
  const broken = run(['migrate']);
  assert.deepEqual([broken.status, broken.stdout], [0, 'image runs it\n']);
  assert.match(broken.stderr, /^ServerDesk: The state file .* is not readable .* It counts as empty\.\n$/);
  assert.deepEqual([await readFile(installation.stateFile, 'utf8'), existsSync(`${installation.stateFile}.bad`)], ['{', false]);
}));

test('when a valid active package cannot be extracted, only migrate and backup use the image version, and every other command stops', needsTar, withInstallation(async installation => {
  assert.deepEqual(imageFallbackCommands, ['migrate', 'backup']);
  const files = await installation.add('1.1.0');
  await installation.setState({ active: '1.1.0' });
  const state = await readFile(installation.stateFile, 'utf8'), { run } = await commandLine(installation);
  // The run directory is a file: nothing can be extracted.
  await rm(installation.runDirectory, { recursive: true });
  await writeFile(installation.runDirectory, '');
  for (const args of stoppingCommands) stopped(run(args), 'extractFailed', args.join(' '));
  for (const args of fallbackCommands) imageRuns(run(args), 'extractFailed', args.join(' '));
  assert.equal(await readFile(installation.runDirectory, 'utf8'), '', 'the run directory stays as it is');
  // A signed archive that tar cannot read: the error is later, and tar prints more than one line.
  await rm(installation.runDirectory);
  const broken = Buffer.from('this is not a gzip file');
  await writeFile(files.archive, broken);
  await writeFile(files.record, JSON.stringify(signedRecord(portalManifestOf('1.1.0', broken), '1.1.0', installation.keys.privateKey)));
  stopped(run(restore), 'extractFailed', 'tar, restore');
  imageRuns(run(['migrate']), 'extractFailed', 'tar, migrate');
  assert.deepEqual(await readdir(path.join(installation.runDirectory, 'tools')), [], 'no folder and no copy stays');
  assert.deepEqual(await installation.recorded(), [], 'nothing of the package ran');
  assert.equal(await readFile(installation.stateFile, 'utf8'), state);
}));

test('when the check of the active package cannot finish, only migrate and backup use the image version', needsTar, withInstallation(async (installation, t) => {
  const files = await installation.add('1.1.0');
  await installation.setState({ active: '1.1.0' });
  // Without facts, the dispatch reads them from the image, which has no key file here.
  const { run } = await commandLine({ ...installation, facts: undefined });
  stopped(run(restore), 'unreadable', 'no key file');
  stopped(run(['new-command']), 'unreadable', 'no key file, an unknown command');
  for (const args of [['migrate', '--check'], ['backup']]) imageRuns(run(args), 'unreadable', args.join(' '));
  // A folder or a file that this user cannot read is no refused package.
  if (windows || process.getuid() === 0) t.diagnostic('Missing read rights are not checked: this needs a normal user on Linux.');
  else {
    const other = await commandLine(installation);
    for (const file of [installation.folderOf('1.1.0'), files.record, files.archive]) {
      const { mode } = await stat(file);
      await chmod(file, 0);
      stopped(other.run(restore), 'unreadable', file);
      imageRuns(other.run(['migrate']), 'unreadable', file);
      await chmod(file, mode);
    }
  }
  assert.deepEqual(await installation.recorded(), [], 'nothing of the package ran');
}));

test('an error after the check also stops the command: a changed archive, and a process that cannot start', needsTar, withInstallation(async installation => {
  const files = await installation.add('1.1.0');
  await installation.setState({ active: '1.1.0' });
  const { imageDirectory, runDirectory, device, facts, env } = installation, tools = path.join(runDirectory, 'tools');
  const dispatch = async (args, options = {}) => {
    const lines = [];
    const status = await dispatchCommand({ args, env, imageDirectory, runDirectory, device, facts, signals: new EventEmitter(), log: line => lines.push(`ServerDesk: ${line}\n`), stdio: 'ignore', ...options });
    return { status: status ?? 0, stdout: status === null ? 'image runs it\n' : '', stderr: lines.join('') };
  };
  // Node.js throws at once when the arguments are too long, and reports a missing program later.
  const long = 'x'.repeat(3 * 1024 * 1024);
  stopped(await dispatch([...restore, long]), 'startFailed', 'long arguments');
  imageRuns(await dispatch(['backup', long]), 'startFailed', 'long arguments, backup');
  const node = process.execPath;
  try {
    process.execPath = installation.at('no-node');
    stopped(await dispatch(restore), 'startFailed', 'no program');
    imageRuns(await dispatch(['migrate']), 'startFailed', 'no program, migrate');
  } finally { process.execPath = node; }
  assert.deepEqual(await readdir(tools), [], 'no folder and no copy stays');
  // The archive changes after the check: the new folder for the extraction is the first step after it.
  const archive = await readFile(files.archive), changed = Buffer.from(archive), original = fsPromises.mkdtemp;
  changed[changed.length - 1] ^= 1;
  try {
    fsPromises.mkdtemp = async (...args) => { await writeFile(files.archive, changed); return original(...args); };
    syncBuiltinESMExports();
    for (const [args, expected] of [[restore, stopped], [['migrate'], imageRuns]]) {
      await writeFile(files.archive, archive);
      expected(await dispatch(args), 'hashMismatch', `changed after the check: ${args[0]}`);
    }
  } finally {
    fsPromises.mkdtemp = original;
    syncBuiltinESMExports();
  }
  assert.deepEqual(await readdir(tools), [], 'no folder and no copy stays');
  assert.deepEqual(await installation.recorded(), [], 'nothing of the package ran');
}));

test('a stop signal goes to the command of the package, and the folder is removed', { skip: tarMissing || (windows && 'Windows has no SIGTERM') }, withInstallation(async installation => {
  await installation.add('1.1.0', { files: { 'scripts/selfhost.mjs': "process.on('SIGTERM',()=>process.exit(9));setInterval(()=>{},1000);console.log('waiting');\n" } });
  await installation.setState({ active: '1.1.0' });
  const { script, cwd } = await commandLine(installation);
  const child = spawn(process.execPath, [script, 'maintenance'], { cwd, env: installation.env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(resolve => child.stdout.once('data', resolve));
  child.kill('SIGTERM');
  assert.equal(await new Promise(resolve => child.once('close', resolve)), 9);
  assert.deepEqual(await readdir(path.join(installation.runDirectory, 'tools')), []);
}));

test('the real selfhost.mjs asks the dispatch first for every command, but not for secrets and the help', withInstallation(async installation => {
  // A copy of the image tree; its dispatch only prints the arguments and ends with 42.
  const tree = installation.at('real');
  await mkdir(path.join(tree, 'scripts'), { recursive: true });
  await cp(path.join(serverDeskRoot, 'scripts', 'selfhost.mjs'), path.join(tree, 'scripts', 'selfhost.mjs'));
  await cp(path.join(serverDeskRoot, 'runtime'), path.join(tree, 'runtime'), { recursive: true });
  await mkdir(path.join(tree, 'lib'));
  await cp(path.join(serverDeskRoot, 'drizzle', 'meta', '_journal.json'), path.join(tree, 'drizzle', 'meta', '_journal.json'));
  await cp(path.join(serverDeskRoot, 'lib', 'release-publisher.json'), path.join(tree, 'lib', 'release-publisher.json'));
  await symlink(path.join(serverDeskRoot, 'node_modules'), path.join(tree, 'node_modules'), windows ? 'junction' : 'dir');
  const dispatch = path.join(tree, 'runtime', 'launcher', 'dispatch.mjs');
  const run = args => spawnSync(process.execPath, [path.join(tree, 'scripts', 'selfhost.mjs'), ...args], { cwd: tree, encoding: 'utf8', env: { ...installation.env, DATABASE_URL: '' } });
  await writeFile(dispatch, 'export const dispatchCommand = async ({ args }) => { console.log(JSON.stringify(args)); return 42; };\n');
  // Also arguments that this version would refuse and a command that only a newer version knows.
  for (const args of [['migrate'], ['migrate', '--check'], ['migrate', '--unknown'], ['backup', '--output', 'x y'], ['restore'], ['maintenance', '--audit-days', '1'], ['import-release', './folder'], ['bootstrap-owner'], ['rewrap-secrets'], ['reset-totp'], ['new-command', '--option']]) {
    const result = run(args);
    assert.deepEqual([result.status, result.stdout, result.stderr], [42, `${JSON.stringify(args)}\n`, ''], args.join(' '));
  }
  const secrets = run(['secrets']);
  assert.deepEqual([secrets.status, secrets.stderr], [0, '']);
  assert.match(secrets.stdout, /^SESSION_SECRET=/m);
  for (const args of [[], ['--help'], ['-h']]) assert.match(run(args).stdout, /^Usage: /, args.join());
  // null: the command runs here, with the checks of this version.
  await writeFile(dispatch, 'export const dispatchCommand = async () => null;\n');
  for (const [args, message] of [[['new-command'], 'Unknown command: new-command'], [['migrate', '--unknown'], 'Invalid or incomplete argument: --unknown']]) {
    const result = run(args);
    assert.deepEqual([result.status, result.stdout, result.stderr.trim()], [1, '', `ServerDesk: ${message}`]);
  }
  await rm(path.join(tree, 'node_modules'));
}));
