import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { portalPackageFiles } from '../portal-package-verify.mjs';
import { packagesFolder } from './support.mjs';

// The package store: <PORTAL_UPDATE_DIRECTORY>/packages/<version>/ with the
// archive and the record of one release. Other files in such a folder do not matter.

/** The folder and the two files of one version in the store. */
export function storedPackage(directory, version) {
  const folder = path.join(directory, packagesFolder, version), names = portalPackageFiles(version);
  return { version, folder, archive: path.join(folder, names.archive), record: path.join(folder, names.record) };
}

/** The entry names in the store, sorted. They are not checked yet. */
export async function storeEntries(directory) {
  return (await readdir(path.join(directory, packagesFolder))).sort();
}

// Only a missing entry is "no". Any other error, for example EACCES or EIO, says
// nothing about the package, so it must not look like a refused one.
const kind = async (file, check) => {
  try { return check(await lstat(file)); } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
    throw error;
  }
};
/** Whether the path is a folder itself and not a link to one. */
export const isPlainFolder = file => kind(file, entry => entry.isDirectory());
/** Whether the path is a regular file and not a link. */
export const isPlainFile = file => kind(file, entry => entry.isFile());
