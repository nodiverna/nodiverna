import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPortalImage } from '../runtime/portal-package-verify.mjs';
import { artifactFile, fileDigest, migrationsOf, readArtifact, recordText, signedRecordFile, signPortalRecord } from './portal-release.mjs';

// Signs the update package of a portal release with the publisher key of
// SERVERDESK_RELEASE_KEY_FILE. Node built-ins only: the sign job of
// .github/workflows/docker-image.yml runs it without a package install.
//   SERVERDESK_RELEASE_KEY_FILE=<key.pem> node scripts/sign-portal-release.mjs X.Y.Z
// It reads .build/portal-artifact.json (scripts/portal-release.mjs stage), hashes
// the archive again and writes the signed record .build/portal-release.json.
// The package job ran third-party code. So the Node.js version, the base
// level and the migrations must also match this checkout: they decide
// where the package may run. createdAt is the time of this script.
// It signs only with the pinned key, so the artifact must name the published
// image. Test packages without an image come from scripts/test-publisher.mjs.

const root = fileURLToPath(new URL('..', import.meta.url));

async function sign(version, env) {
  if (!env.SERVERDESK_RELEASE_KEY_FILE) throw new Error('Set SERVERDESK_RELEASE_KEY_FILE to the publisher private key file. The record is signed with it and checked against lib/release-publisher.json.');
  const build = path.join(root, '.build'), artifact = readArtifact(build, version);
  const actual = await fileDigest(path.join(build, artifact.name));
  if (actual.size !== artifact.size || actual.sha256 !== artifact.sha256) throw new Error(`${artifact.name} does not match ${artifactFile}.`);
  if (!isPortalImage(artifact.image)) throw new Error(`${artifactFile} names no image. Bind the package to the pushed image first: scripts/portal-release.mjs bind.`);
  const base = JSON.parse(fs.readFileSync(path.join(root, 'runtime/base-level.json'), 'utf8')), migrations = migrationsOf(fs.readdirSync(path.join(root, 'drizzle')));
  if (artifact.node !== base.node || artifact.baseLevel !== base.baseLevel || artifact.migrations?.count !== migrations.count || artifact.migrations?.last !== migrations.last) {
    throw new Error(`${artifactFile} does not match the Node.js version, the base level or the migrations of this checkout. Build the package from this commit.`);
  }
  const publicKeyPem = JSON.parse(fs.readFileSync(path.join(root, 'lib/release-publisher.json'), 'utf8')).publicKey;
  let privateKey;
  try { privateKey = crypto.createPrivateKey(fs.readFileSync(env.SERVERDESK_RELEASE_KEY_FILE)); } catch { throw new Error('The file of SERVERDESK_RELEASE_KEY_FILE is not a readable private key.'); }
  if (!crypto.createPublicKey(privateKey).equals(crypto.createPublicKey(publicKeyPem))) throw new Error('The release signing key does not match lib/release-publisher.json.');
  const record = signPortalRecord({ artifact, image: artifact.image, createdAt: Date.now(), privateKey, publicKeyPem });
  fs.writeFileSync(path.join(root, signedRecordFile), recordText(record));
  console.log(record.manifest);
}

const [version, ...rest] = process.argv.slice(2);
try {
  if (!version || rest.length) throw new Error('Usage: node scripts/sign-portal-release.mjs X.Y.Z');
  await sign(version, process.env);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
