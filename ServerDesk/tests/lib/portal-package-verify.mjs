// The one check of a signed portal package (runtime/portal-package-verify.mjs)
// with a throwaway key: the record, every manifest rule, the signature, the
// archive, the copy of the checked bytes, and that a record of one kind
// (portal, agent, plugin) never passes the check of another kind.
import assert from 'node:assert/strict';
import { createHash, randomUUID, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agentReleaseFiles, verifyAgentRelease } from '../../runtime/agent-release-verify.mjs';
import { pluginExePath, verifyPluginRelease } from '../../runtime/plugin-release-verify.mjs';
import { isPortalImage, parsePortalRecord, PortalPackageError, portalPackageFiles, portalPackageLimits, verifyPortalArchive, verifyPortalRecord } from '../../runtime/portal-package-verify.mjs';
import { portalManifestOf, signedRecord, testKeys } from '../support/portal-packages.mjs';

const keys = testKeys(), { publicKeyPem } = keys, version = '1.2.3';
const archive = Buffer.from('a portal archive');
const digest = `sha256:${'0123456789abcdef'.repeat(4)}`;
const record = (changes = {}) => signedRecord(portalManifestOf(version, archive, changes), version, keys.privateKey);
const refused = (reason, label) => error => {
  assert.ok(error instanceof PortalPackageError, `${label}: ${error}`);
  assert.equal(error.reason, reason, label);
  return true;
};

test('a valid record gives its manifest, with an image or with null', () => {
  assert.deepEqual(portalPackageFiles(version), { archive: 'ServerDesk-Portal-1.2.3-linux-x64.tar.gz', record: 'ServerDesk-Portal-1.2.3-release.json' });
  assert.deepEqual(portalPackageLimits, { record: 16384, manifest: 4096, archive: 524288000 });
  for (const image of [null, { name: 'ghcr.io/nodiverna/nodiverna', digest }, { name: 'registry.example/a/b/portal_1', digest }]) {
    assert.deepEqual(verifyPortalRecord({ record: parsePortalRecord(JSON.stringify(record({ image }))), publicKeyPem, version }), portalManifestOf(version, archive, { image }));
  }
  assert.equal(verifyPortalRecord({ record: record({ archive: { ...portalManifestOf(version, archive).archive, size: portalPackageLimits.archive } }), publicKeyPem, version }).archive.size, 524288000, 'exactly 500 MiB');
});

test('each wrong manifest field is refused as manifestInvalid, although the signature is valid', () => {
  const valid = portalManifestOf(version, archive);
  const entry = (key, changes) => ({ [key]: { ...valid[key], ...changes } });
  const without = key => { const copy = { ...valid }; delete copy[key]; return JSON.stringify(copy); };
  const cases = [
    ['another key', { extra: 1 }], ...['kind', 'schema', 'version', 'platform', 'node', 'baseLevel', 'archive', 'migrations', 'image', 'createdAt'].map(key => [`no ${key}`, without(key)]),
    ['kind plugin', { kind: 'plugin' }], ['schema 2', { schema: 2 }], ['schema text', { schema: '1' }],
    ['another version', { version: '1.2.4' }], ['a dev version', { version: '1.2.3-dev.abc1234' }],
    ['another platform', { platform: 'linux-arm64' }], ['node as a number', { node: 22 }], ['a full node version', { node: '22.1.0' }],
    ...[0, -1, 1.5, '1', null].map(baseLevel => [`base level ${baseLevel}`, { baseLevel }]),
    ['archive null', { archive: null }], ['archive with another key', entry('archive', { url: 'https://portal.example/x' })],
    ['another file name', entry('archive', { name: 'ServerDesk-Portal-1.2.4-linux-x64.tar.gz' })], ['a path', entry('archive', { name: '../ServerDesk-Portal-1.2.3-linux-x64.tar.gz' })],
    ['over 500 MiB', entry('archive', { size: portalPackageLimits.archive + 1 })], ['size 0', entry('archive', { size: 0 })], ['size as text', entry('archive', { size: '16' })],
    ['an upper-case hash', entry('archive', { sha256: 'A'.repeat(64) })], ['a short hash', entry('archive', { sha256: 'a'.repeat(63) })],
    ['no migrations', entry('migrations', { count: 0 })], ['a migration path', entry('migrations', { last: '../0001_x.sql' })], ['migrations as a list', { migrations: [] }],
    ['image undefined text', { image: 'ghcr.io/nodiverna/nodiverna' }], ['image with another key', { image: { name: 'ghcr.io/nodiverna/nodiverna', digest, tag: '1.2.3' } }],
    ['image without a digest', { image: { name: 'ghcr.io/nodiverna/nodiverna' } }], ['image with a tag', { image: { name: 'ghcr.io/nodiverna/nodiverna:1.2.3', digest } }],
    ['image with a digest in the name', { image: { name: `ghcr.io/nodiverna/nodiverna@${digest}`, digest } }], ['image name with upper case', { image: { name: 'ghcr.io/Nodiverna/nodiverna', digest } }],
    ...['a'.repeat(64), 'sha256:', `sha256:${'a'.repeat(63)}`, `sha256:${'a'.repeat(65)}`, `sha256:${'A'.repeat(64)}`, `sha512:${'a'.repeat(64)}`, `${digest}\n`, null].map(value => [`digest ${value}`, { image: { name: 'ghcr.io/nodiverna/nodiverna', digest: value } }]),
    ...['2026-12-01', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00.000+01:00', '2026-13-01T10:00:00.000Z', 'now', '', 1796119200000, null].map(createdAt => [`createdAt ${createdAt}`, { createdAt }]),
    ['a list', '[]'], ['null', 'null'], ['no JSON', '{'],
  ];
  for (const [label, changes] of cases) {
    const value = typeof changes === 'string' ? signedRecord(changes, version, keys.privateKey) : record(changes);
    assert.throws(() => verifyPortalRecord({ record: value, publicKeyPem, version }), refused('manifestInvalid', label));
  }
  assert.equal(isPortalImage(null), false);
});

test('the record must have exactly three keys, the expected version and at most 4096 and 16384 characters', () => {
  const value = record();
  for (const [label, changed] of [['null', null], ['a list', []], ['a text', 'x'], ['another key', { ...value, id: randomUUID() }], ['no signature', { version, manifest: value.manifest }], ['another version', { ...value, version: '1.2.4' }], ['a manifest object', { ...value, manifest: {} }]]) {
    assert.throws(() => verifyPortalRecord({ record: changed, publicKeyPem, version }), refused('manifestInvalid', label));
  }
  // The caller expects another version, or something that is no version.
  for (const expected of ['1.2.4', '01.2.3', '1.2.3-dev.abc1234', '../1.2.3', '', undefined]) {
    assert.throws(() => verifyPortalRecord({ record: { ...value, version: expected }, publicKeyPem, version: expected }), refused('manifestInvalid', String(expected)));
  }
  const padded = length => { const text = value.manifest; return signedRecord(text.slice(0, -1) + ' '.repeat(length - text.length) + '}', version, keys.privateKey); };
  assert.equal(padded(4096).manifest.length, 4096);
  assert.equal(verifyPortalRecord({ record: padded(4096), publicKeyPem, version }).version, version);
  assert.throws(() => verifyPortalRecord({ record: padded(4097), publicKeyPem, version }), refused('manifestInvalid', '4097 characters'));
  const text = JSON.stringify(value);
  assert.deepEqual(parsePortalRecord(Buffer.from(text.padEnd(16384))), value);
  assert.throws(() => parsePortalRecord(text.padEnd(16385)), refused('manifestInvalid', 'a large record'));
  assert.throws(() => parsePortalRecord(Buffer.from('{')), refused('manifestInvalid', 'no JSON'));
});

test('a changed signature, a changed manifest and another key are signatureInvalid', () => {
  const value = record(), bytes = Buffer.from(value.signature, 'base64');
  bytes[bytes.length - 1] ^= 1;
  for (const [label, changed] of [
    ['a changed signature', { ...value, signature: bytes.toString('base64') }], ['an empty signature', { ...value, signature: '' }], ['no text', { ...value, signature: 1 }],
    ['base64 with a space', { ...value, signature: value.signature + ' ' }], ['a long signature', { ...value, signature: 'A'.repeat(260) }],
    ['a changed manifest', { ...value, manifest: value.manifest.replace('"baseLevel":1', '"baseLevel":0') }], ['another key', signedRecord(value.manifest, version, testKeys().privateKey)],
  ]) assert.throws(() => verifyPortalRecord({ record: changed, publicKeyPem, version }), refused('signatureInvalid', label));
  assert.throws(() => verifyPortalRecord({ record: value, publicKeyPem: 'no key', version }), refused('signatureInvalid', 'a broken key'));
});

test('the archive must have the signed size and hash, and the copy has exactly the checked bytes', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'serverdesk-portal-verify-'));
  try {
    const at = name => path.join(directory, name), large = Buffer.alloc(3 * 1024 * 1024 + 17, 'portal');
    const manifest = portalManifestOf(version, large);
    await writeFile(at('archive'), large);
    await verifyPortalArchive({ file: at('archive'), manifest });
    await verifyPortalArchive({ file: at('archive'), manifest, copyTo: at('copy') });
    assert.ok((await readFile(at('copy'))).equals(large));
    await assert.rejects(verifyPortalArchive({ file: at('archive'), manifest, copyTo: at('copy') }), { code: 'EEXIST' }, 'an existing file is never overwritten');
    const changed = Buffer.from(large);
    changed[large.length - 1] ^= 1;
    for (const [label, bytes] of [['a changed byte', changed], ['a shorter file', large.subarray(1)], ['a longer file', Buffer.concat([large, Buffer.from('x')])], ['an empty file', Buffer.alloc(0)]]) {
      await writeFile(at('changed'), bytes);
      await assert.rejects(verifyPortalArchive({ file: at('changed'), manifest }), refused('hashMismatch', label));
    }
    assert.equal(existsSync(at('other-copy')), false);
    await assert.rejects(verifyPortalArchive({ file: directory, manifest }), /is not a regular file/);
    await assert.rejects(verifyPortalArchive({ file: at('missing'), manifest }), { code: 'ENOENT' });
    try { await symlink(at('archive'), at('link'), 'file'); } catch (error) {
      if (error?.code !== 'EPERM') throw error;
      t.diagnostic('The link is not checked: creating it needs more rights here.');
      return;
    }
    await assert.rejects(verifyPortalArchive({ file: at('link'), manifest }), /is not a regular file/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

// ---- One key signs three kinds of releases ------------------------------------------
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const signature = text => sign('sha256', Buffer.from(text), keys.privateKey).toString('base64');
const portal = record();
const file = Buffer.from('a file'), common = { sha256: sha256(file), size: file.length };
const agentManifest = JSON.stringify({
  version, protocolVersion: 3, minProtocolVersion: 3, os: ['Windows Server 2022'], arch: 'x64', path: `/downloads/${agentReleaseFiles(version).zip}`, ...common, layout: 'single-exe',
  exe: { path: `/downloads/${agentReleaseFiles(version).exe}`, ...common }, changelog: { features: ['A'], fixes: [] }, createdAt: '2026-12-01T10:00:00.000Z',
});
const pluginManifest = JSON.stringify({
  kind: 'plugin', name: 'dns', target: 'dns', role: 'dns', version, minAgentVersion: '4.21.2', protocolVersion: 1, os: ['Windows Server 2022'], arch: 'x64', capabilities: ['dns-read'],
  exe: { path: pluginExePath('dns', version), ...common }, changelog: { features: ['A'], fixes: [] }, createdAt: '2026-12-01T10:00:00.000Z',
});
const wrap = (manifest, extra = {}) => ({ id: randomUUID(), version, manifest, signature: signature(manifest), ...common, createdAt: 1, ...extra });
const agent = wrap(agentManifest), plugin = wrap(pluginManifest, { name: 'dns' });

test('a portal record never passes the agent and the plugin check', () => {
  // The controls: each record passes its own check with this key.
  assert.equal(verifyAgentRelease({ record: agent, publicKeyPem, version }).version, version);
  assert.equal(verifyPluginRelease({ record: plugin, publicKeyPem, name: 'dns', version }).name, 'dns');
  for (const [label, value] of [['the record', portal], ['its signed manifest in an agent record', { ...wrap(portal.manifest), signature: portal.signature }]]) {
    assert.throws(() => verifyAgentRelease({ record: value, publicKeyPem, version }), { name: 'AgentReleaseError', reason: 'manifestInvalid' }, label);
  }
  for (const [label, value] of [['the record', portal], ['its signed manifest in a plugin record', { ...wrap(portal.manifest, { name: 'dns' }), signature: portal.signature }]]) {
    assert.throws(() => verifyPluginRelease({ record: value, publicKeyPem, name: 'dns', version }), { name: 'PluginReleaseError', reason: 'manifestInvalid' }, label);
  }
});

test('an agent record and a plugin record never pass the portal check', () => {
  assert.equal(verifyPortalRecord({ record: portal, publicKeyPem, version }).kind, 'portal-package');
  for (const [label, value] of [['agent', agent], ['plugin', plugin]]) {
    assert.throws(() => verifyPortalRecord({ record: value, publicKeyPem, version }), refused('manifestInvalid', `${label}: the record`));
    const wrapped = { version, manifest: value.manifest, signature: value.signature };
    assert.throws(() => verifyPortalRecord({ record: wrapped, publicKeyPem, version }), refused('manifestInvalid', `${label}: its signed manifest in a portal record`));
  }
});
