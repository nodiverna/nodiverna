import crypto from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isBaseVersion } from './release-version.mjs';

// The one check of a signed portal package from the CI
// (scripts/sign-portal-release.mjs, .github/workflows/docker-image.yml). The
// CLI scripts/portal-release.mjs (verify, assets), the launcher of the image
// (runtime/launcher/) and the download of the portal all call it, so they can
// never accept different packages.
// Plain JavaScript with Node built-ins only: the launcher runs it before any
// package is loaded, and the sign and release jobs run it without an install.

const recordKeys = ['manifest', 'signature', 'version'];
const manifestKeys = ['archive', 'baseLevel', 'createdAt', 'image', 'kind', 'migrations', 'node', 'platform', 'schema', 'version'];
const digest = /^[a-f0-9]{64}$/;
const imageDigest = /^sha256:[a-f0-9]{64}$/;
// A repository name without a tag and without a digest, for example ghcr.io/nodiverna/nodiverna.
const imageName = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*){1,4}$/;
const migrationName = /^\d{4}_[A-Za-z0-9_-]+\.sql$/;
const nodeMajor = /^[1-9]\d{0,2}$/;

/** The only platform of a package: the image is amd64 only. */
export const portalPackagePlatform = 'linux-x64';
/** The largest record file in bytes, the longest manifest text and the largest archive in bytes. */
export const portalPackageLimits = Object.freeze({ record: 16 * 1024, manifest: 4096, archive: 500 * 1024 * 1024 });

/** The two file names of one portal package, in the release and in the store. */
export const portalPackageFiles = version => ({
  archive: `ServerDesk-Portal-${version}-${portalPackagePlatform}.tar.gz`,
  record: `ServerDesk-Portal-${version}-release.json`,
});

/**
 * A refused package. `reason` is signatureInvalid for the signature,
 * hashMismatch for an archive that does not match the manifest, and
 * manifestInvalid for everything else.
 */
export class PortalPackageError extends Error {
  constructor(message, reason) {
    super(message);
    this.name = 'PortalPackageError';
    this.reason = reason;
  }
}
const invalid = message => new PortalPackageError(message, 'manifestInvalid');
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => isObject(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const isCount = value => Number.isSafeInteger(value) && value >= 1;

/** Whether the value is an image entry of a manifest: {name, digest} without any other key. */
export const isPortalImage = value => exactKeys(value, ['name', 'digest'])
  && typeof value.name === 'string' && value.name.length <= 200 && imageName.test(value.name)
  && typeof value.digest === 'string' && imageDigest.test(value.digest);

/**
 * The first problem of a parsed portal manifest, or null. `version` is the
 * version that the caller expects.
 * @param {any} manifest
 * @param {string} version
 * @returns {string | null}
 */
export function portalManifestProblem(manifest, version) {
  if (!exactKeys(manifest, manifestKeys)) return `The portal package manifest must have exactly the keys ${manifestKeys.join(', ')}.`;
  if (manifest.kind !== 'portal-package') return 'The manifest is not a portal package manifest.';
  if (manifest.schema !== 1) return 'The portal package manifest has an unknown schema.';
  if (!isBaseVersion(manifest.version) || manifest.version !== version) return `The portal package manifest must have the version ${version}.`;
  if (manifest.platform !== portalPackagePlatform) return `The portal package platform must be ${portalPackagePlatform}.`;
  if (typeof manifest.node !== 'string' || !nodeMajor.test(manifest.node)) return 'The portal package needs the Node.js major version as text.';
  if (!isCount(manifest.baseLevel)) return 'The base level of the portal package must be a whole number from 1.';
  const { archive, migrations, image, createdAt } = manifest;
  if (!exactKeys(archive, ['name', 'size', 'sha256'])) return 'The archive entry must have exactly name, size and sha256.';
  if (archive.name !== portalPackageFiles(version).archive) return `The portal package archive must have the name ${portalPackageFiles(version).archive}.`;
  if (!isCount(archive.size) || archive.size > portalPackageLimits.archive) return 'The portal package archive must have a size of at most 500 MiB.';
  if (typeof archive.sha256 !== 'string' || !digest.test(archive.sha256)) return 'The portal package archive needs a SHA-256.';
  if (!exactKeys(migrations, ['count', 'last']) || !isCount(migrations.count) || typeof migrations.last !== 'string' || migrations.last.length > 200 || !migrationName.test(migrations.last)) {
    return 'The migrations entry must have exactly the number and the last file name.';
  }
  if (image !== null && !isPortalImage(image)) return 'The image entry must be null or have exactly the repository name and a sha256 digest.';
  // Only the form of toISOString, so one time has one text.
  if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt)) || new Date(createdAt).toISOString() !== createdAt) return 'The portal package manifest needs createdAt as an ISO time in UTC.';
  return null;
}

/**
 * The record object of a record file. Refuses a file above 16 KiB and text
 * that is not JSON; verifyPortalRecord checks the object.
 * @param {Buffer | string} content
 * @returns {any}
 */
export function parsePortalRecord(content) {
  if (Buffer.byteLength(content) > portalPackageLimits.record) throw invalid('The portal package record is larger than 16 KiB.');
  try { return JSON.parse(content.toString('utf8')); } catch { throw invalid('The portal package record is not valid JSON.'); }
}

/**
 * Checks a signed portal record: the exact keys, the expected version, the
 * signature over the exact manifest text against the given public key, and
 * every manifest rule. Every failure is a PortalPackageError with its reason.
 * @param {{ record: any, publicKeyPem: string | Buffer, version: string }} input
 * @returns {any} the parsed manifest
 */
export function verifyPortalRecord({ record, publicKeyPem, version }) {
  if (!exactKeys(record, recordKeys)) throw invalid('The portal package record must have exactly the keys version, manifest and signature.');
  if (!isBaseVersion(version)) throw invalid(`The portal package version ${JSON.stringify(version)} must be X.Y.Z.`);
  if (record.version !== version) throw invalid(`The portal package record must have the version ${version}.`);
  if (typeof record.manifest !== 'string' || record.manifest.length > portalPackageLimits.manifest) throw invalid('The portal package manifest must be a text of at most 4096 characters.');
  let valid = false;
  try {
    const signature = Buffer.from(record.signature, 'base64');
    // Canonical base64 of at most 256 characters, as for agent and plugin releases.
    valid = record.signature.length <= 256 && signature.toString('base64') === record.signature
      && crypto.verify('sha256', Buffer.from(record.manifest, 'utf8'), crypto.createPublicKey(publicKeyPem), signature);
  } catch { valid = false; }
  if (!valid) throw new PortalPackageError('The portal package signature does not match the publisher key.', 'signatureInvalid');
  let manifest;
  try { manifest = JSON.parse(record.manifest); } catch { throw invalid('The portal package manifest is not valid JSON.'); }
  const problem = portalManifestProblem(manifest, version);
  if (problem) throw invalid(problem);
  return manifest;
}

/**
 * Opens a regular file for reading. A link, a folder, a pipe or a device is
 * refused, and the open never waits for a writer of a pipe.
 * @param {string} file
 * @returns {Promise<import('node:fs/promises').FileHandle>}
 */
export async function openRegularFile(file) {
  if (!(await lstat(file)).isFile()) throw new Error(`${file} is not a regular file.`);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`${file} is not a regular file.`);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Writes the whole chunk: one write call may take only a part of it. */
async function writeAll(handle, chunk) {
  for (let offset = 0; offset < chunk.length;) offset += (await handle.write(chunk, offset, chunk.length - offset)).bytesWritten;
}

/**
 * Checks the archive against the signed manifest: the size and the SHA-256,
 * streamed. With `copyTo` it also writes the bytes that it hashed to that new
 * file, so the caller can extract exactly the checked bytes, whatever
 * happens to `file` afterwards. A failure is hashMismatch, and `copyTo` is then
 * not usable.
 * @param {{ file: string, manifest: any, copyTo?: string }} input
 */
export async function verifyPortalArchive({ file, manifest, copyTo }) {
  const mismatch = () => new PortalPackageError(`${manifest.archive.name} does not match the signed manifest.`, 'hashMismatch');
  const source = await openRegularFile(file);
  let target = null;
  try {
    if ((await source.stat()).size !== manifest.archive.size) throw mismatch();
    if (copyTo !== undefined) target = await open(copyTo, 'wx', 0o600);
    const hash = crypto.createHash('sha256');
    let size = 0;
    for await (const chunk of source.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 })) {
      size += chunk.length;
      // A file that grows while it is read stops here, not at the end.
      if (size > manifest.archive.size) throw mismatch();
      hash.update(chunk);
      if (target) await writeAll(target, chunk);
    }
    if (size !== manifest.archive.size || hash.digest('hex') !== manifest.archive.sha256) throw mismatch();
  } finally {
    await target?.close();
    await source.close();
  }
}
