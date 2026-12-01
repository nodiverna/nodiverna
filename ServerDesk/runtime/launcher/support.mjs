import { accessSync, constants, existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { isBaseVersion } from '../release-version.mjs';

// Whether this installation may use update packages from the data volume
// (docs/self-hosting.md, "Update packages"). The launcher and the dispatch of
// scripts/selfhost.mjs both ask here, so they always decide the same.

/** The subfolder of PORTAL_UPDATE_DIRECTORY that holds one folder per package. */
export const packagesFolder = 'packages';

/** The version of the image: what SERVERDESK_VERSION says before a package changes it for its own process. */
export const imageVersionOf = env => env.SERVERDESK_VERSION || 'dev';

/** The number of the file system that holds the path. */
export const deviceOf = file => statSync(file).dev;

/**
 * Creates the directory and its missing parents with mode 0700. The recursive
 * mkdirSync of Node.js never returns below a folder that refuses new entries
 * with ENOENT, for example /proc.
 */
function createDirectory(directory) {
  if (existsSync(directory)) return;
  const parent = path.dirname(directory);
  if (parent !== directory) createDirectory(parent);
  try { mkdirSync(directory, { mode: 0o700 }); } catch (error) {
    // Another container that starts at the same time created it first.
    if (error?.code !== 'EEXIST') throw error;
  }
}

/** Whether the process can use the directory. With `create`, a missing one is created with mode 0700. */
function usable(directory, create) {
  try {
    if (create) createDirectory(directory);
    if (!statSync(directory).isDirectory()) return false;
    accessSync(directory, constants.R_OK | constants.W_OK | constants.X_OK);
    return true;
  } catch { return false; }
}

/**
 * The support decision. `reason` is `supported`, or the first reason against
 * packages in this order: `disabled`, `azure`, `devBuild`, `noDirectory`,
 * `noPersistentData`. Only the launcher passes `create`: the command line tools
 * may run as another user and must not create the store.
 * @param {{ env: Record<string, string | undefined>, create?: boolean, device?: (file: string) => number }} input
 * @returns {{ supported: boolean, reason: string, directory: string | null }}
 */
export function updateSupport({ env, create = false, device = deviceOf }) {
  const no = reason => ({ supported: false, reason, directory: null });
  if ((env.PORTAL_SELF_UPDATE ?? '').trim().toLowerCase() === 'off') return no('disabled');
  if (env.CONTAINER_APP_NAME) return no('azure');
  if (!isBaseVersion(imageVersionOf(env))) return no('devBuild');
  if (!env.PORTAL_UPDATE_DIRECTORY) return no('noDirectory');
  const directory = path.resolve(env.PORTAL_UPDATE_DIRECTORY);
  if (!usable(directory, create) || !usable(path.join(directory, packagesFolder), create)) return no('noDirectory');
  try {
    // The same file system as the container itself: lost with the container.
    if (device(directory) === device(path.parse(directory).root)) return no('noPersistentData');
  } catch { return no('noDirectory'); }
  return { supported: true, reason: 'supported', directory };
}
