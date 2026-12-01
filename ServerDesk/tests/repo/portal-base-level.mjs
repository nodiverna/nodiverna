// The base level of the image (runtime/base-level.json). A package runs only on
// an image with the same Node.js major version and the same or a higher base
// level. So a change of the base stage of the Dockerfile must be a decision:
// this test fails until somebody updates the file as its comment says.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { serverDeskRoot } from '../support/paths.mjs';

/** The text of the base stage with LF line endings: from its FROM line to the next one. */
export function baseStage(dockerfile) {
  const stage = dockerfile.replaceAll('\r\n', '\n').split(/^(?=FROM )/m).find(part => /^FROM \S+ AS base\n/.test(part));
  assert.ok(stage, 'the Dockerfile has a stage base');
  return stage;
}
/** The first difference between the Dockerfile and the file, or null. */
export function baseLevelProblem(dockerfile, level) {
  const stage = baseStage(dockerfile), node = /^FROM node:(\d+)[-.]/.exec(stage)?.[1];
  if (node !== level.node) return `The base stage has Node.js ${node}, but runtime/base-level.json has ${level.node}. Increase baseLevel and set node.`;
  const hash = createHash('sha256').update(stage).digest('hex');
  if (hash !== level.baseStageSha256) return `The base stage of the Dockerfile changed. Decide about baseLevel as the comment in runtime/base-level.json says, then set baseStageSha256 to ${hash}.`;
  return null;
}

const dockerfile = readFileSync(serverDeskRoot + 'Dockerfile', 'utf8');
const level = JSON.parse(readFileSync(serverDeskRoot + 'runtime/base-level.json', 'utf8'));
assert.deepEqual(Object.keys(level), ['comment', 'baseLevel', 'node', 'baseStageSha256']);
assert.ok(Number.isSafeInteger(level.baseLevel) && level.baseLevel >= 1, 'the base level is a whole number from 1');
assert.equal(baseLevelProblem(dockerfile, level), null);
assert.ok(level.comment.includes('Increase baseLevel when a package built from this commit cannot run on the previous image (new Node.js major version, a new system package that the app needs); else only update the hash.'), 'the rule is in the file');
// The runtime stage builds on this stage, so its packages are the ones of the image.
assert.match(dockerfile, /^FROM base AS runtime$/m);

// The check fails for a new Node.js version and for a changed stage, not for another stage or CRLF.
const changed = (from, to) => { assert.ok(dockerfile.includes(from), from); return baseLevelProblem(dockerfile.replace(from, to), level); };
assert.match(changed('FROM node:22-bookworm-slim AS base', 'FROM node:24-bookworm-slim AS base'), /has Node\.js 24, but runtime\/base-level\.json has 22/);
assert.match(changed('FROM node:22-bookworm-slim AS base', 'FROM node:22-trixie-slim AS base'), /set baseStageSha256 to [0-9a-f]{64}\.$/);
assert.match(changed('postgresql-client-17; \\', 'postgresql-client-17 imagemagick; \\'), /The base stage of the Dockerfile changed/);
assert.equal(changed('RUN pnpm build', 'RUN pnpm build --debug'), null);
assert.equal(baseLevelProblem(dockerfile.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n'), level), null);
console.log(`PASS portal base level: level ${level.baseLevel}, Node.js ${level.node}, the base stage matches.`);
