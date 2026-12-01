// The version of the portal (runtime/portal-version.mjs): every form of
// SERVERDESK_VERSION with its kind, wrong and empty values that never return the
// raw text, a fresh read at each call, the numeric comparison and the step, the one rule for
// "too old", the minimum of a manifest, and one source for every caller.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { comparePortalVersions, firstPortalVersion, minPortalVersionOf, portalBuild, portalTooOld, portalVersion, portalVersionStep } from '../../runtime/portal-version.mjs';
import { serverDeskRoot } from '../support/paths.mjs';

const at = value => portalBuild({ SERVERDESK_VERSION: value });

test('portalBuild gives the version and the kind of every form, and never the raw text of another value', () => {
  for (const [value, kind] of [['0.1.0', 'release'], ['0.0.0', 'release'], ['12.34.56', 'release'], ['edge-abc1234', 'edge'], ['edge-0000000', 'edge'], ['dev-abc1234', 'dev'], ['dev', 'dev']]) {
    assert.deepEqual(at(value), { version: value, kind }, value);
    assert.equal(portalVersion({ SERVERDESK_VERSION: value }), value);
  }
  for (const env of [{}, { SERVERDESK_VERSION: undefined }, { SERVERDESK_VERSION: '' }]) {
    assert.deepEqual(portalBuild(env), { version: 'dev', kind: 'dev' });
    assert.equal(portalVersion(env), 'dev');
  }
  for (const value of ['v0.1.0', '0.1', '0.1.0.0', '00.1.0', '0.01.0', '0.1.00', '0.1.0-rc.1', '0.1.0-dev.abc1234', '0.1.0+1', ' 0.1.0', '0.1.0 ', '0.1.0\n', ' ', 'edge', 'edge-', 'edge-abc123', 'edge-abc12345', 'edge-ABC1234', 'edge-ghijklm', 'dev-', 'dev-abc123', 'dev-ABC1234', 'dev-abc1234\n', 'Dev', 'unknown', 'latest', 'https://portal.example/?x=1', 1, null]) {
    assert.deepEqual(at(value), { version: 'unknown', kind: 'unknown' }, JSON.stringify(value));
    assert.equal(portalVersion({ SERVERDESK_VERSION: value }), 'unknown');
  }
});

test('the environment is read at each call', () => {
  const before = process.env.SERVERDESK_VERSION;
  try {
    for (const [value, expected] of [['0.1.0', { version: '0.1.0', kind: 'release' }], ['0.2.0', { version: '0.2.0', kind: 'release' }], ['edge-abc1234', { version: 'edge-abc1234', kind: 'edge' }], ['x', { version: 'unknown', kind: 'unknown' }]]) {
      process.env.SERVERDESK_VERSION = value;
      assert.deepEqual([portalBuild(), portalVersion()], [expected, expected.version]);
    }
    assert.equal(portalTooOld('9.0.0'), false, 'unknown');
    process.env.SERVERDESK_VERSION = '0.1.0';
    assert.equal(portalTooOld('9.0.0'), true, 'the default build is the one that runs now');
    delete process.env.SERVERDESK_VERSION;
    assert.deepEqual(portalBuild(), { version: 'dev', kind: 'dev' });
    assert.deepEqual(portalBuild({ SERVERDESK_VERSION: '1.0.0' }), { version: '1.0.0', kind: 'release' }, 'another environment in the same process');
  } finally { if (before === undefined) delete process.env.SERVERDESK_VERSION; else process.env.SERVERDESK_VERSION = before; }
});

test('comparePortalVersions compares X.Y.Z as numbers and gives null for anything else', () => {
  for (const [left, right, expected] of [['0.9.0', '0.10.0', -1], ['0.10.0', '0.9.0', 1], ['0.1.0', '0.1.0', 0], ['1.0.0', '0.99.99', 1], ['0.1.9', '0.1.10', -1], ['9.0.0', '10.0.0', -1]]) {
    assert.equal(comparePortalVersions(left, right), expected, `${left} and ${right}`);
  }
  // A dev agent version has a rank, but it is no portal version.
  for (const other of ['dev', 'edge-abc1234', 'dev-abc1234', 'unknown', '0.1', 'v0.1.0', '0.1.0-dev.abc1234', '', null, undefined, 1]) {
    assert.equal(comparePortalVersions(other, '0.1.0'), null, String(other));
    assert.equal(comparePortalVersions('0.1.0', other), null, String(other));
  }
});

test('portalVersionStep names the first part that differs, in both directions, and gives null for anything else', () => {
  for (const [left, right, expected] of [['0.1.0', '0.1.1', 'patch'], ['0.1.9', '0.1.10', 'patch'], ['0.9.0', '0.10.0', 'minor'], ['0.1.5', '0.2.0', 'minor'], ['0.9.9', '1.0.0', 'major'], ['1.2.3', '10.2.3', 'major'], ['1.0.0', '2.1.1', 'major'], ['1.0.0', '1.0.0', null]]) {
    assert.equal(portalVersionStep(left, right), expected, `${left} to ${right}`);
    assert.equal(portalVersionStep(right, left), expected, `${right} to ${left}`);
  }
  for (const other of ['dev', 'edge-abc1234', 'unknown', '0.1', 'v0.1.0', '0.1.0-dev.abc1234', '0.1.0-rc.1', '01.0.0', '', null, undefined, 1]) {
    assert.deepEqual([portalVersionStep(other, '0.1.0'), portalVersionStep('0.1.0', other)], [null, null], String(other));
  }
});

test('only a released portal below the minimum is too old; without the field the minimum is 0.1.0', () => {
  assert.equal(firstPortalVersion, '0.1.0');
  for (const [version, minimum, expected] of [['0.1.0', '0.1.0', false], ['0.1.0', '0.1.1', true], ['0.9.0', '0.10.0', true], ['0.10.0', '0.9.0', false], ['0.2.0', '0.2.0', false], ['1.0.0', '2.0.0', true], ['0.0.9', '0.1.0', true]]) {
    assert.equal(portalTooOld(minimum, at(version)), expected, `portal ${version}, minimum ${minimum}`);
  }
  for (const value of ['edge-abc1234', 'dev-abc1234', 'dev', '', undefined, 'latest']) assert.equal(portalTooOld('99.0.0', at(value)), false, String(value));
  assert.deepEqual([minPortalVersionOf({}), minPortalVersionOf({ minPortalVersion: '0.1.0' }), minPortalVersionOf({ minPortalVersion: '0.2.0' })], ['0.1.0', '0.1.0', '0.2.0']);
});

test('the module uses no package and not package.json, and every caller of the version uses it', () => {
  const read = file => readFileSync(path.join(serverDeskRoot, file), 'utf8');
  assert.deepEqual([...read('runtime/portal-version.mjs').matchAll(/^import .* from '([^']+)';$/gm)].map(match => match[1]), ['./release-version.mjs']);
  for (const file of ['runtime/usage-report.mjs', 'runtime/release-import.mjs', 'lib/server/devices/vulnerability-sync.ts']) {
    const source = read(file);
    assert.match(source, /import ?\{ ?portalVersion ?\} from '[./a-z]*\/portal-version\.mjs';/, file);
    assert.ok(!source.includes('package.json') && !source.includes('SERVERDESK_VERSION'), file);
  }
  assert.ok(!/export .*portalVersion/.test(read('runtime/usage-report.mjs')), 'no second source');
});
