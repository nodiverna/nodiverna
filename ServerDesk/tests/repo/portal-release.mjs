// The update package of a portal release: scripts/portal-release.mjs (package
// data, digests, bind, stage, image-digest, assets, verify), the signing script
// scripts/sign-portal-release.mjs and "portal-package" of the test publisher.
// Two archives of the same files have the same bytes, for a folder and with
// the tar options of the image (with GNU tar; without it, that part is skipped).
// The packages here are small synthetic trees and all keys are throwaway keys;
// the registry is a stub.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, symlinkSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { registryDigest } from '../../scripts/app-release.mjs';
import { archiveOptions, bindPortalPackage, migrationsOf, portalManifest, signPortalRecord, stagePortalBuild, writePortalPackage } from '../../scripts/portal-release.mjs';
import { productionPublisherFingerprint, publisherFingerprint, TestPublisherError, treeArchive, writeTestPortalPackage } from '../../scripts/test-publisher.mjs';
import { portalPackageFiles, verifyPortalArchive, verifyPortalRecord } from '../../runtime/portal-package-verify.mjs';
import { serverDeskRoot } from '../support/paths.mjs';
import { tarMissing, writeTree } from '../support/portal-packages.mjs';

const version = '1.2.3', names = portalPackageFiles(version);
const image = 'ghcr.io/nodiverna/nodiverna', imageDigest = `sha256:${'0123456789abcdef'.repeat(4)}`;
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const pem = key => key.export({ type: key.type === 'private' ? 'pkcs8' : 'spki', format: 'pem' });
const keyPair = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
/** The env of this process without any GITHUB_ or REGISTRY_ variable. */
const childEnv = extra => ({ ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:GITHUB|REGISTRY|SERVERDESK)_/i.test(name))), ...extra });

async function inFolder(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'serverdesk-portal-release-'));
  try { return await run(name => path.join(directory, name)); } finally { await rm(directory, { recursive: true, force: true }); }
}
const tree = (directory, files = {}) => writeTree(directory, { label: 'tree', files: { 'drizzle/0001_second.sql': 'SELECT 2;\n', [`public/${'long-folder-name/'.repeat(8)}file.txt`]: 'long', 'empty.txt': '', ...files } });

// The files that the sign and release jobs need, with a throwaway pin and two migrations.
const scripts = ['scripts/portal-release.mjs', 'scripts/sign-portal-release.mjs', 'scripts/app-release.mjs', 'runtime/portal-package-verify.mjs', 'runtime/release-version.mjs'];
async function checkout(root) {
  const keys = keyPair(), put = async (file, content) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content); };
  for (const file of scripts) await put(file, await readFile(path.join(serverDeskRoot, file)));
  await put('lib/release-publisher.json', JSON.stringify({ publicKey: pem(keys.publicKey) }));
  await put('runtime/base-level.json', JSON.stringify({ baseLevel: 1, node: '22' }));
  for (const file of ['0000_first.sql', '0001_second.sql']) await put(`drizzle/${file}`, 'SELECT 1;\n');
  await put('key.pem', pem(keys.privateKey));
  const node = (script, args, env = {}) => spawnSync(process.execPath, [`scripts/${script}.mjs`, ...args], { cwd: root, encoding: 'utf8', env: childEnv(env) });
  return { keys, put, node, release: (...args) => node('portal-release', args), sign: (env = { SERVERDESK_RELEASE_KEY_FILE: path.join(root, 'key.pem') }, args = [version]) => node('sign-portal-release', args, env) };
}
/** A build folder as the publish job uploads it. */
const build = (out, content = 'archive', changes = {}) => writePortalPackage({ version, out, archive: async file => { await writeFile(file, content); return { node: '22', baseLevel: 1, migrations: { count: 2, last: '0001_second.sql' }, ...changes }; } });

test('two archives of the same files have the same bytes, also with other times, and other files have others', () => inFolder(async at => {
  for (const name of ['a', 'b']) await tree(at(name));
  await utimes(path.join(at('b'), 'server.js'), 1, 1);
  const first = treeArchive(at('a'));
  assert.ok(first.equals(treeArchive(at('b'))));
  assert.equal(first.readUInt32LE(4), 0, 'gzip has no time');
  await writeFile(path.join(at('b'), 'empty.txt'), 'x');
  assert.ok(!first.equals(treeArchive(at('b'))));
  // Sorted names, time 0 and owner 0 in each header.
  const tar = gunzipSync(first), found = [];
  for (let offset = 0; tar[offset]; ) {
    const field = (start, length) => tar.toString('latin1', offset + start, offset + start + length).replace(/\0.*$/s, '');
    const size = Number.parseInt(field(124, 12), 8);
    assert.deepEqual([field(108, 8), field(116, 8), field(136, 12)].map(value => Number.parseInt(value, 8)), [0, 0, 0]);
    if (field(156, 1) !== 'L') found.push(field(0, 100));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  assert.deepEqual(found.slice(0, 4), ['./', './drizzle/', './drizzle/0000_first.sql', './drizzle/0001_second.sql']);
}));

test('tar extracts an archive of a folder with long names, empty files and links', { skip: tarMissing }, () => inFolder(async at => {
  await tree(at('a'));
  // On Windows, tar may not create a link before its target exists.
  const linked = process.platform !== 'win32';
  if (linked) symlinkSync('server.js', path.join(at('a'), 'link.js'), 'file');
  if (linked) await chmod(path.join(at('a'), 'server.js'), 0o755);
  await mkdir(at('out'));
  const result = spawnSync('tar', ['-xzf', '-', '--no-same-owner'], { cwd: at('out'), input: treeArchive(at('a')), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const listed = async root => (await readdir(root, { recursive: true })).map(String).sort();
  assert.deepEqual(await listed(at('out')), await listed(at('a')));
  for (const file of ['server.js', 'empty.txt', `public/${'long-folder-name/'.repeat(8)}file.txt`, ...(linked ? ['link.js'] : [])]) {
    assert.equal(await readFile(path.join(at('out'), file), 'utf8'), await readFile(path.join(at('a'), file), 'utf8'), file);
  }
}));

const gnuTar = spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout?.includes('GNU tar') && spawnSync('gzip', ['--version']).status === 0;
test('the tar options of the image give the same bytes for the same files', { skip: !gnuTar && 'GNU tar and gzip are not installed' }, () => inFolder(async at => {
  for (const name of ['a', 'b']) await tree(at(name));
  for (const [file, time] of [['server.js', 1], ['drizzle', 2], ['', 3]]) await utimes(path.join(at('b'), file), time, time);
  const archive = name => {
    const result = spawnSync('tar', [...archiveOptions, '.'], { cwd: at(name), maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
    assert.equal(result.status, 0, String(result.stderr));
    return result.stdout;
  };
  const first = archive('a');
  assert.ok(first.equals(archive('b')));
  assert.equal(first.readUInt32LE(4), 0, 'gzip has no time');
  assert.equal(first[3] & 0x08, 0, 'gzip has no name');
  await mkdir(at('out'));
  assert.equal(spawnSync('tar', ['-xzf', '-'], { cwd: at('out'), input: first }).status, 0);
  assert.equal(await readFile(path.join(at('out'), 'server.js'), 'utf8'), await readFile(path.join(at('a'), 'server.js'), 'utf8'));
}));

test('the package step writes the archive and its facts, and an error leaves nothing', () => inFolder(async at => {
  const artifact = await build(at('out'));
  assert.deepEqual(artifact, { version, name: names.archive, size: 7, sha256: sha256('archive'), platform: 'linux-x64', node: '22', baseLevel: 1, migrations: { count: 2, last: '0001_second.sql' } });
  assert.deepEqual(JSON.parse(await readFile(path.join(at('out'), 'portal-artifact.json'), 'utf8')), artifact);
  assert.deepEqual((await readdir(at('out'))).sort(), [names.archive, 'portal-artifact.json'].sort());
  await assert.rejects(build(at('out')), /exists already\. Use an empty folder\./);
  await assert.rejects(writePortalPackage({ version, out: at('failed'), archive: async file => { await writeFile(file, 'half'); throw new Error('docker failed'); } }), /docker failed/);
  assert.deepEqual(await readdir(at('failed')), []);
  for (const bad of ['1.2', 'v1.2.3', '1.2.3-dev.abc1234', 'dev', undefined]) await assert.rejects(writePortalPackage({ version: bad, out: at('bad'), archive: async () => {} }), { message: `Portal version "${bad}" must be X.Y.Z.` });
  assert.equal(existsSync(at('bad')), false);
  assert.deepEqual(migrationsOf(['meta', '0001_b.sql', '0000_a.sql', 'schema.lock.sql']), { count: 2, last: '0001_b.sql' });
  assert.throws(() => migrationsOf(['meta']), /no migration/);
}));

test('bind needs the same bytes and the same facts, and then stores the image', () => inFolder(async at => {
  await build(at('first'));
  await build(at('same'));
  await build(at('bytes'), 'changed');
  await build(at('facts'), 'archive', { baseLevel: 2 });
  const bind = (again, changes = {}) => bindPortalPackage({ directory: at('first'), again: at(again), version, image, imageDigest, ...changes });
  const before = await readFile(path.join(at('first'), 'portal-artifact.json'), 'utf8');
  for (const again of ['bytes', 'facts']) await assert.rejects(bind(again), /^Error: The package of ghcr\.io\/nodiverna\/nodiverna@sha256:[0-9a-f]{64} \(SHA-256 [0-9a-f]{64}\) differs from the package of the tested image/);
  for (const changes of [{ imageDigest: '' }, { imageDigest: 'latest' }, { image: `${image}:1.2.3` }]) await assert.rejects(bind('same', changes), /must be a repository name without a tag and sha256:/);
  await assert.rejects(bind('same', { version: '1.2.4' }), /is not for version 1\.2\.4\./);
  // The metadata of the second package say the same, but its archive does not.
  await writeFile(path.join(at('same'), names.archive), 'ARCHIVE');
  await assert.rejects(bind('same'), { message: `${names.archive} does not match portal-artifact.json.` });
  assert.equal(await readFile(path.join(at('first'), 'portal-artifact.json'), 'utf8'), before, 'a refusal changes nothing');
  await writeFile(path.join(at('same'), names.archive), 'archive');
  assert.deepEqual((await bind('same')).image, { name: image, digest: imageDigest });
  assert.deepEqual(JSON.parse(await readFile(path.join(at('first'), 'portal-artifact.json'), 'utf8')), { ...JSON.parse(before), image: { name: image, digest: imageDigest } });
}));

test('stage copies only the two build files into .build/ and refuses links and every other entry', t => inFolder(async at => {
  const fresh = async () => { await rm(at('from'), { recursive: true, force: true }); await build(at('from')); };
  await fresh();
  await mkdir(at('to'));
  assert.deepEqual(stagePortalBuild({ from: at('from'), to: at('to'), version }), ['.build/portal-artifact.json', `.build/${names.archive}`]);
  assert.deepEqual([await readdir(at('to')), (await readdir(path.join(at('to'), '.build'))).sort()], [['.build'], [names.archive, 'portal-artifact.json'].sort()]);
  let number = 0;
  const refused = async (message, label, expected = version) => {
    const to = at(`refused-${number++}`);
    await mkdir(to);
    assert.throws(() => stagePortalBuild({ from: at('from'), to, version: expected }), { message }, label);
    assert.deepEqual(await readdir(to), [], `nothing is copied: ${label}`);
  };
  for (const name of ['portal-release.json', names.record, 'scripts.mjs', portalPackageFiles('1.2.4').archive]) {
    await fresh();
    await writeFile(path.join(at('from'), name), 'evil');
    await refused(`The build artifact has an unexpected entry: ${name}.`, name);
  }
  await fresh();
  await mkdir(path.join(at('from'), 'scripts'));
  await refused('The build artifact has an unexpected entry: scripts.', 'a folder');
  await fresh();
  await refused(`The build artifact has an unexpected entry: ${names.archive}.`, 'another version', '1.2.4');
  await refused('Portal version "../1" must be X.Y.Z.', 'no version', '../1');
  for (const name of ['portal-artifact.json', names.archive]) {
    await fresh();
    await rm(path.join(at('from'), name));
    await refused(`The build artifact has no ${name}.`, `no ${name}`);
  }
  await fresh();
  await writeFile(path.join(at('from'), 'portal-artifact.json'), JSON.stringify({ version: '1.2.4' }));
  await refused('portal-artifact.json is not for version 1.2.3.', 'metadata of another version');
  for (const name of ['portal-artifact.json', names.archive]) {
    await fresh();
    await cp(path.join(at('from'), name), at('outside'));
    await rm(path.join(at('from'), name));
    try { symlinkSync(at('outside'), path.join(at('from'), name), 'file'); } catch (error) {
      if (error?.code !== 'EPERM') throw error;
      t.diagnostic('Links are not checked: creating them needs more rights here.');
      return;
    }
    await refused(`The build artifact has a link: ${name}.`, `a link ${name}`);
  }
}));

test('stage and digests print no value that could be a workflow command', t => inFolder(async at => {
  const { release } = await checkout(at('checkout'));
  const plain = await build(at('build')), file = path.join(at('build'), 'portal-artifact.json');
  const outputs = async () => {
    const results = ['stage', 'digests'].map(command => [command, release(command, '--dir', at('build'), '--version', version)]);
    for (const [command, { stdout, stderr }] of results) {
      for (const line of `${stdout}\n${stderr}`.split(/\r\n|\r|\n/)) assert.ok(!line.trimStart().startsWith('::') && !line.includes('##['), `${command}: ${line}`);
    }
    return results.map(([, result]) => result);
  };
  for (const result of await outputs()) assert.equal(result.status, 0, result.stderr);
  for (const attack of ['\n::error::evil', '\r::add-mask::evil', '##[error]evil']) {
    for (const changes of [
      { version: `${version}${attack}` }, { node: `22${attack}` }, { baseLevel: `1${attack}` }, { platform: `linux-x64${attack}` }, { name: `${names.archive}${attack}` }, { size: `7${attack}` }, { sha256: `${plain.sha256}${attack}` },
      { migrations: { count: 2, last: `0001_second.sql${attack}` } }, { migrations: { count: `2${attack}`, last: '0001_second.sql' } },
      { image: { name: `${image}${attack}`, digest: imageDigest } }, { image: { name: image, digest: `${imageDigest}${attack}` } }, { image: attack },
    ]) {
      await writeFile(file, JSON.stringify({ ...plain, ...changes }));
      for (const result of await outputs()) {
        assert.deepEqual([result.status, result.stdout], [1, ''], JSON.stringify(changes));
        assert.match(result.stderr, /^portal-artifact\.json is not (?:valid|for version)/);
        assert.ok(!result.stderr.includes('evil'), 'the value is in no error text');
      }
    }
  }
  // A file name in the download is also chosen by the publish job.
  await writeFile(file, JSON.stringify(plain));
  try { await writeFile(path.join(at('build'), '##[error]evil'), ''); } catch (error) { t.diagnostic(`The name is not checked: ${error.code}`); return; }
  if (process.platform !== 'win32') await writeFile(path.join(at('build'), '\n::error::evil'), '');
  const [staged] = await outputs();
  assert.equal(staged.status, 1);
  assert.match(staged.stderr, /^The build artifact has an unexpected entry: \?+error\?+evil\.$/m);
}));

test('stage, sign, assets and verify make exactly the two assets with the digest of the image', () => inFolder(async at => {
  const root = at('checkout'), { keys, put, release, sign } = await checkout(root);
  await build(at('build'));
  await build(at('again'));
  const run = (...args) => { const result = release(...args); assert.equal(result.status, 0, result.stderr); return result.stdout; };
  const summary = at('summary.md');
  assert.match(run('digests', '--dir', at('build'), '--version', version), new RegExp(`SHA-256: ${sha256('archive')}\\n`));
  run('bind', '--dir', at('build'), '--again', at('again'), '--version', version, '--image', image, '--digest', imageDigest);
  assert.match(run('stage', '--dir', at('build'), '--version', version), new RegExp(`^Copied \\.build/portal-artifact\\.json, .*\\n[\\s\\S]*Image: ${image}@${imageDigest}\\n$`));
  const shown = spawnSync(process.execPath, ['scripts/portal-release.mjs', 'digests', '--dir', '.build', '--version', version], { cwd: root, encoding: 'utf8', env: childEnv({ GITHUB_STEP_SUMMARY: summary }) });
  assert.equal(shown.status, 0, shown.stderr);
  assert.ok((await readFile(summary, 'utf8')).includes(`| SHA-256 | \`${sha256('archive')}\` |`));

  const missing = release('assets', '--out', at('early'), '--version', version);
  assert.deepEqual([missing.status, missing.stderr.trim()], [1, '.build/portal-release.json is missing. Sign the build with scripts/sign-portal-release.mjs first.']);
  const before = Date.now(), signed = sign();
  assert.equal(signed.status, 0, signed.stderr);
  run('assets', '--out', at('assets'), '--version', version);
  assert.deepEqual((await readdir(at('assets'))).sort(), Object.values(names).sort(), 'exactly two assets');
  const record = JSON.parse(await readFile(path.join(at('assets'), names.record), 'utf8')), manifest = JSON.parse(record.manifest);
  assert.deepEqual([Object.keys(record), record.version], [['version', 'manifest', 'signature'], version]);
  assert.deepEqual({ ...manifest, createdAt: null }, {
    kind: 'portal-package', schema: 1, version, platform: 'linux-x64', node: '22', baseLevel: 1, archive: { name: names.archive, size: 7, sha256: sha256('archive') },
    migrations: { count: 2, last: '0001_second.sql' }, image: { name: image, digest: imageDigest }, createdAt: null,
  });
  assert.ok(Date.parse(manifest.createdAt) >= before && Date.parse(manifest.createdAt) <= Date.now(), 'createdAt is the time of the signing');
  assert.ok(crypto.verify('sha256', Buffer.from(record.manifest), { key: keys.publicKey, dsaEncoding: 'der' }, Buffer.from(record.signature, 'base64')), 'ECDSA P-256, SHA-256, DER, base64');
  const verify = (...extra) => release('verify', '--dir', at('assets'), '--version', version, ...extra);
  assert.equal(verify('--require-image').stdout.trim(), `Portal ${version}: the release assets match the signature of lib/release-publisher.json. Image: ${image}@${imageDigest}`);

  const fails = async (change, message, ...extra) => {
    const saved = at('saved');
    await cp(at('assets'), saved, { recursive: true });
    await change();
    const result = verify(...extra);
    assert.equal(result.status, 1, message.source);
    assert.match(result.stderr, message);
    await rm(at('assets'), { recursive: true });
    await cp(saved, at('assets'), { recursive: true });
    await rm(saved, { recursive: true });
  };
  await fails(() => writeFile(path.join(at('assets'), names.archive), 'ARCHIVE'), /does not match the signed manifest/);
  await fails(() => writeFile(path.join(at('assets'), names.record), JSON.stringify({ ...record, manifest: record.manifest.replace('"baseLevel":1', '"baseLevel":2') })), /signature does not match/);
  await fails(() => writeFile(path.join(at('assets'), 'extra.txt'), ''), /unexpected entry: extra\.txt/);
  await fails(() => put('lib/release-publisher.json', JSON.stringify({ publicKey: pem(keyPair().publicKey) })), /signature does not match/);
  await put('lib/release-publisher.json', JSON.stringify({ publicKey: pem(keys.publicKey) }));
  const other = release('verify', '--dir', at('assets'), '--version', '1.2.4');
  assert.equal(other.status, 1);

  // The signing script never signs a build without an image.
  await rm(path.join(root, '.build'), { recursive: true });
  run('stage', '--dir', at('again'), '--version', version);
  assert.equal(sign().status, 1);
  assert.equal(existsSync(path.join(root, '.build', 'portal-release.json')), false);
  // A valid test record without an image, made directly, never becomes a release.
  const unbound = JSON.parse(await readFile(path.join(root, '.build', 'portal-artifact.json'), 'utf8'));
  await put('.build/portal-release.json', JSON.stringify(signPortalRecord({ artifact: unbound, image: null, createdAt: before, privateKey: keys.privateKey, publicKeyPem: pem(keys.publicKey) })));
  run('assets', '--out', at('no-image'), '--version', version);
  assert.equal(release('verify', '--dir', at('no-image'), '--version', version).status, 0);
  const refused = release('verify', '--dir', at('no-image'), '--version', version, '--require-image');
  assert.deepEqual([refused.status, refused.stderr.trim()], [1, 'The manifest of portal 1.2.3 names no image.']);
}));

test('the signing script refuses another key, changed files and facts that differ from its checkout', () => inFolder(async at => {
  const root = at('checkout'), { keys, put, sign } = await checkout(root);
  await build(path.join(root, '.build'));
  const artifact = { ...JSON.parse(await readFile(path.join(root, '.build', 'portal-artifact.json'), 'utf8')), image: { name: image, digest: imageDigest } };
  await put('.build/portal-artifact.json', JSON.stringify(artifact));
  const refused = (message, env, args) => {
    const result = sign(env, args);
    assert.equal(result.status, 1, message.source);
    assert.match(result.stderr, message);
    assert.equal(result.stdout, '');
    assert.equal(existsSync(path.join(root, '.build', 'portal-release.json')), false);
  };
  refused(/^Set SERVERDESK_RELEASE_KEY_FILE to the publisher private key file\./, {});
  refused(/^Usage: /, undefined, []);
  refused(/is not for version 1\.2\.4\./, undefined, ['1.2.4']);
  const other = at('other.pem');
  await writeFile(other, pem(keyPair().privateKey));
  refused(/^The release signing key does not match lib\/release-publisher\.json\.$/m, { SERVERDESK_RELEASE_KEY_FILE: other });
  await writeFile(other, 'not a key');
  refused(/is not a readable private key/, { SERVERDESK_RELEASE_KEY_FILE: other });
  await put('lib/release-publisher.json', JSON.stringify({ publicKey: pem(crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey) }));
  refused(/does not match lib\/release-publisher\.json/);
  await put('lib/release-publisher.json', JSON.stringify({ publicKey: pem(keys.publicKey) }));
  const changed = async (changes, message) => { await put('.build/portal-artifact.json', JSON.stringify({ ...artifact, ...changes })); refused(message); };
  for (const changes of [{ node: '24' }, { baseLevel: 2 }, { migrations: { count: 3, last: '0002_third.sql' } }, { migrations: { count: 2, last: '0001_other.sql' } }]) {
    await changed(changes, /does not match the Node\.js version, the base level or the migrations of this checkout/);
  }
  await changed({ baseLevel: '1' }, /is not valid: The base level/);
  await changed({ migrations: undefined }, /is not valid: The migrations entry/);
  await changed({ size: 8 }, /does not match portal-artifact\.json/);
  await changed({ name: '../key.pem' }, /is not valid: The portal package archive must have the name/);
  for (const value of [null, undefined]) await changed({ image: value }, /^portal-artifact\.json names no image\. Bind the package to the pushed image first/);
  await changed({ platform: 'linux-arm64' }, /platform must be linux-x64/);
  await changed({ image: { name: `${image}:latest`, digest: imageDigest } }, /The image entry must be null or have/);
  await put('.build/portal-artifact.json', JSON.stringify(artifact));
  await put(`.build/${names.archive}`, 'ARCHIVE');
  refused(/does not match portal-artifact\.json/);
  await put(`.build/${names.archive}`, 'archive');
  assert.equal(sign().status, 0);
  // The whole path from the sign job uses only Node built-ins.
  for (const file of scripts) {
    for (const [, specifier] of (await readFile(path.join(serverDeskRoot, file), 'utf8')).matchAll(/^import [^'"]*['"]([^'"]+)['"]/gm)) assert.ok(specifier.startsWith('node:') || specifier.startsWith('.'), `${file} imports ${specifier}`);
  }
  assert.throws(() => portalManifest({ artifact, image: null, createdAt: Number.NaN }), RangeError);
}));

// ---- The registry ------------------------------------------------------------------
const secret = 'gh-token-0123456789', bearer = 'pull-token-abcdef';
const registryEnv = { REGISTRY_USERNAME: 'octo', REGISTRY_TOKEN: secret };
const stub = answers => {
  const calls = [];
  return {
    calls,
    fetch: async (url, options) => {
      calls.push({ url, options });
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return { status: answer.status, headers: new Headers(answer.headers), json: async () => { if (answer.body === undefined) throw new SyntaxError('no JSON'); return answer.body; } };
    },
  };
};
const token = { status: 200, body: { token: bearer } };

test('image-digest asks GHCR with a pull token and takes only 200 with a digest', async () => {
  const { calls, fetch } = stub([token, { status: 200, headers: { 'Docker-Content-Digest': imageDigest } }]);
  assert.equal(await registryDigest({ image, version }, { env: registryEnv, fetch }), imageDigest);
  assert.equal(calls[0].url, 'https://ghcr.io/token?service=ghcr.io&scope=repository:nodiverna/nodiverna:pull');
  assert.deepEqual(calls[0].options.headers, { Authorization: `Basic ${Buffer.from(`octo:${secret}`).toString('base64')}` });
  assert.deepEqual([calls[1].url, calls[1].options.method, calls[1].options.headers.Authorization], ['https://ghcr.io/v2/nodiverna/nodiverna/manifests/1.2.3', 'HEAD', `Bearer ${bearer}`]);
  assert.ok(calls[1].options.headers.Accept.startsWith('application/vnd.oci.image.index.v1+json'), 'the index digest when there is an index');
  for (const call of calls) assert.deepEqual([call.options.redirect, call.options.signal instanceof AbortSignal], ['error', true]);
  for (const [answers, reason] of [
    [[token, { status: 404 }], 'HTTP 404'], [[token, { status: 401 }], 'HTTP 401'], [[token, { status: 500 }], 'HTTP 500'],
    [[token, { status: 404, headers: { 'Docker-Content-Digest': imageDigest } }], 'HTTP 404'],
    [[token, { status: 200 }], 'the answer has no digest'], [[token, { status: 200, headers: { 'Docker-Content-Digest': 'sha256:abc' } }], 'the answer has no digest'],
    [[{ status: 403 }], 'token request HTTP 403'], [[{ status: 200 }], 'the token answer is not JSON'], [[{ status: 200, body: {} }], 'the token answer has no token'], [[{ status: 200, body: { token: 5 } }], 'the token answer has no token'],
    [[new TypeError('fetch failed')], 'fetch failed'], [[token, new TypeError('fetch failed')], 'fetch failed'],
  ]) {
    await assert.rejects(registryDigest({ image, version }, { env: registryEnv, fetch: stub(answers).fetch }), error => {
      assert.equal(error.message, `Cannot check the registry for ${image}:${version} (${reason}).`);
      return !error.message.includes(secret) && !error.message.includes(bearer);
    });
  }
  const none = stub([]);
  await assert.rejects(registryDigest({ image: 'docker.io/example/nodiverna', version }, { fetch: none.fetch }), /only ghcr\.io gives a digest here/);
  await assert.rejects(registryDigest({ image: 'quay.io/a/b', version }, { fetch: none.fetch }), /must be ghcr\.io/);
  await assert.rejects(registryDigest({ image, version: '../x' }, { fetch: none.fetch }), /is not valid/);
  assert.deepEqual(none.calls, []);
});

test('the image-digest command prints the digest, and --check compares the image of the artifact', () => inFolder(async at => {
  const root = at('checkout'), { put } = await checkout(root);
  const artifact = await build(path.join(root, '.build'));
  // A local registry stands for GHCR: a preload sends the two requests of the script to it.
  let digest = imageDigest;
  const server = createServer((request, response) => {
    if (request.url.startsWith('/token')) response.end(JSON.stringify({ token: bearer }));
    else { if (request.method === 'HEAD' && request.url === '/v2/nodiverna/nodiverna/manifests/1.2.3') response.writeHead(200, { 'Docker-Content-Digest': digest }); else response.writeHead(404); response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const preload = at('preload.mjs');
    await writeFile(preload, `const real=globalThis.fetch;globalThis.fetch=(url,options)=>real(String(url).replace('https://ghcr.io','http://127.0.0.1:${server.address().port}'),options);`);
    const run = (...args) => new Promise(resolve => {
      const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, 'scripts/portal-release.mjs', 'image-digest', '--image', image, ...args], { cwd: root, env: childEnv() });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('close', status => resolve([status, stdout.trim(), stderr.trim()]));
    });
    assert.deepEqual(await run('--version', version), [0, imageDigest, '']);
    assert.deepEqual(await run('--version', '9.9.9'), [1, '', `Cannot check the registry for ${image}:9.9.9 (HTTP 404).`]);
    const bound = value => put('.build/portal-artifact.json', JSON.stringify({ ...artifact, image: value }));
    await bound({ name: image, digest: imageDigest });
    assert.deepEqual(await run('--version', version, '--check'), [0, imageDigest, '']);
    const other = `sha256:${'f'.repeat(64)}`;
    for (const value of [undefined, null, { name: image, digest: other }, { name: 'ghcr.io/other/nodiverna', digest: imageDigest }]) {
      await bound(value);
      const [status, stdout, stderr] = await run('--version', version, '--check');
      assert.deepEqual([status, stdout], [1, '']);
      assert.match(stderr, /^The build artifact names (?:no image|the image [^ ]+), but the registry has ghcr\.io\/nodiverna\/nodiverna@sha256:/);
    }
    await bound({ name: image, digest: imageDigest });
    digest = other;
    assert.equal((await run('--version', version, '--check'))[0], 1, 'the tag moved to another image');
  } finally { await new Promise(resolve => server.close(resolve)); }
}));

test('wrong commands and options print the usage', () => inFolder(async at => {
  const root = at('checkout'), { release } = await checkout(root);
  for (const args of [[], ['plan'], ['toString'], ['package', '--version', version], ['digests', '--version', version], ['verify', '--dir', 'x', '--version', version, '--check'], ['stage', '--dir', 'x', '--version', version, '--require-image'], ['image-digest', '--image', image], ['assets', '--out', 'x'], ['verify', 'x', '--dir', 'x', '--version', version]]) {
    const result = release(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /^Usage: node scripts\/portal-release\.mjs package --image <ref>/, args.join(' '));
  }
}));

// ---- The test publisher ------------------------------------------------------------
test('the test publisher writes a package of a folder that verifies with its key, twice with the same archive', () => inFolder(async at => {
  const { privateKey, publicKey } = keyPair(), key = at('test.pem'), publicKeyPem = pem(publicKey);
  await writeFile(key, pem(privateKey));
  await tree(at('tree'));
  const cli = (...args) => spawnSync(process.execPath, [path.join(serverDeskRoot, 'scripts', 'test-publisher.mjs'), 'portal-package', ...args], { encoding: 'utf8', env: childEnv() });
  const archives = [];
  for (const out of ['one', 'two']) {
    const result = cli('--key', key, '--version', version, '--tree', at('tree'), '--out', at(out));
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { version, directory: at(out), files: names });
    assert.deepEqual((await readdir(at(out))).sort(), Object.values(names).sort());
    const manifest = verifyPortalRecord({ record: JSON.parse(await readFile(path.join(at(out), names.record), 'utf8')), publicKeyPem, version });
    assert.deepEqual([manifest.image, manifest.node, manifest.baseLevel, manifest.migrations], [null, '22', 1, { count: 2, last: '0001_second.sql' }]);
    await verifyPortalArchive({ file: path.join(at(out), names.archive), manifest });
    archives.push(await readFile(path.join(at(out), names.archive)));
  }
  assert.ok(archives[0].equals(archives[1]));
  const refused = async (args, message) => {
    const result = cli('--key', key, '--version', version, '--tree', at('tree'), '--out', at('refused'), ...args);
    assert.equal(result.status, 1, String(message));
    assert.match(result.stderr, message);
    assert.equal(existsSync(at('refused')), false, 'nothing is written');
  };
  await refused(['--image', 'nodiverna:smoke'], /^Usage: /);
  await refused(['--version', '1.2'], /must be X\.Y\.Z/);
  await refused(['--exe-size', '5'], /^Usage: /);
  await refused(['--key', path.join(at('.data'), 'key.pem')], /is below a \.data\/ directory\./);
  await refused(['--key', at('missing.pem')], /does not exist\. Create it with/);
  assert.match(cli('--key', key, '--version', version, '--out', at('refused')).stderr, /^Usage: /);
  assert.match(cli('--key', key, '--version', version, '--tree', at('tree'), '--out', at('one')).stderr, /exists already\. Use an empty folder\./);
  await mkdir(at('empty'));
  assert.match(cli('--key', key, '--version', version, '--tree', at('empty'), '--out', at('refused')).stderr, /has no valid runtime\/base-level\.json/);
  // A throwaway key stands for the production key.
  await rm(at('refused'), { recursive: true, force: true });
  await assert.rejects(writeTestPortalPackage({ key, out: at('refused'), version, tree: at('tree'), productionFingerprint: publisherFingerprint(publicKeyPem) }),
    error => error instanceof TestPublisherError && error.message.includes('holds the production publisher key'));
  assert.equal(existsSync(at('refused')), false);
  assert.match(productionPublisherFingerprint, /^[0-9a-f]{64}$/);
}));
