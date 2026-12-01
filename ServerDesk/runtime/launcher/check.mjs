import { readFileSync } from 'node:fs';
import path from 'node:path';
import { openRegularFile, parsePortalRecord, PortalPackageError, portalPackageLimits, verifyPortalArchive, verifyPortalRecord } from '../portal-package-verify.mjs';
import { comparePortalVersions } from '../portal-version.mjs';
import { isBaseVersion } from '../release-version.mjs';
import { isPlainFile, isPlainFolder, storedPackage } from './store.mjs';

// The checks of one package in the store. Nothing of a package runs or is
// extracted before checkPackage returned its manifest.

/** A package that is not used. `reason` is the short name in the log line. */
export class PackageRefused extends Error {
  constructor(reason, message) {
    super(message);
    this.name = 'PackageRefused';
    this.reason = reason;
  }
}

/**
 * What a package is compared with: the publisher key and the base level of the
 * image, the running Node.js and the image version. Every file comes from the
 * image, never from the store.
 * @param {string} imageDirectory
 * @param {string} imageVersion
 */
export function imageFacts(imageDirectory, imageVersion) {
  const json = file => JSON.parse(readFileSync(path.join(imageDirectory, file), 'utf8'));
  return {
    publicKeyPem: json('lib/release-publisher.json').publicKey,
    baseLevel: json('runtime/base-level.json').baseLevel,
    platform: `${process.platform}-${process.arch}`,
    node: process.versions.node.split('.')[0],
    version: imageVersion,
  };
}

/** The parsed record file of a package, at most 16 KiB of it. */
async function readRecord(file) {
  const handle = await openRegularFile(file);
  try {
    if ((await handle.stat()).size > portalPackageLimits.record) throw new PortalPackageError('The portal package record is larger than 16 KiB.', 'manifestInvalid');
    return parsePortalRecord(await handle.readFile());
  } finally { await handle.close(); }
}

/**
 * Checks one entry of the store and returns the package with its signed
 * manifest. The cheap checks come first, the hash of the archive last. Every
 * refusal is a PackageRefused or PortalPackageError with its reason.
 * @param {{ directory: string, name: string, facts: ReturnType<typeof imageFacts>, blocked: Record<string, { reason: string }> }} input
 */
export async function checkPackage({ directory, name, facts, blocked }) {
  if (!isBaseVersion(name)) throw new PackageRefused('nameInvalid', 'the folder name is not X.Y.Z');
  const files = storedPackage(directory, name);
  if (!await isPlainFolder(files.folder)) throw new PackageRefused('notAFolder', 'it is not a folder');
  for (const file of [files.record, files.archive]) {
    if (!await isPlainFile(file)) throw new PackageRefused('fileInvalid', `${path.basename(file)} is missing or not a regular file`);
  }
  const manifest = verifyPortalRecord({ record: await readRecord(files.record), publicKeyPem: facts.publicKeyPem, version: name });
  if (manifest.platform !== facts.platform) throw new PackageRefused('platform', `it is for ${manifest.platform}, and this is ${facts.platform}`);
  if (manifest.node !== facts.node) throw new PackageRefused('node', `it needs Node.js ${manifest.node}, and the image has ${facts.node}`);
  if (!(manifest.baseLevel <= facts.baseLevel)) throw new PackageRefused('baseLevel', `it needs an image with base level ${manifest.baseLevel}, and this image has ${facts.baseLevel}`);
  if (comparePortalVersions(name, facts.version) !== 1) throw new PackageRefused('notNewer', `it is not newer than the image version ${facts.version}`);
  if (Object.hasOwn(blocked, name)) throw new PackageRefused('blocked', `it is blocked (${JSON.stringify(blocked[name].reason)})`);
  await verifyPortalArchive({ file: files.archive, manifest });
  return { ...files, manifest };
}
