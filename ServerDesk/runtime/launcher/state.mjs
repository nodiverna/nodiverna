import { randomUUID } from 'node:crypto';
import { lstat, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { openRegularFile } from '../portal-package-verify.mjs';
import { isBaseVersion } from '../release-version.mjs';

// The state file of the package store: <PORTAL_UPDATE_DIRECTORY>/state.json.
//   schema   1
//   active   the version of the package that last became ready here, or null
//   blocked  {"X.Y.Z": {"reason": "startFailed", "at": "<ISO time>"}}
//   pending  free for the update sequence, or null
// Only the launcher writes it. The running portal can change it too, so it
// decides only between packages that passed every check.

const limit = 1024 * 1024;

/** The path of the state file below the update directory. */
export const stateFile = directory => path.join(directory, 'state.json');
/** A new, empty state. */
export const emptyState = () => ({ schema: 1, active: null, blocked: {}, pending: null });

function parseState(text) {
  const value = JSON.parse(text);
  const isObject = entry => !!entry && typeof entry === 'object' && !Array.isArray(entry);
  if (!isObject(value) || value.schema !== 1) throw new Error('unknown schema');
  if (value.active !== null && !isBaseVersion(value.active)) throw new Error('active is not valid');
  if (!isObject(value.blocked) || Object.entries(value.blocked).some(([version, entry]) => !isBaseVersion(version) || !isObject(entry) || typeof entry.reason !== 'string' || typeof entry.at !== 'string')) throw new Error('blocked is not valid');
  return { schema: 1, active: value.active, blocked: value.blocked, pending: value.pending ?? null };
}

/**
 * Reads the state. A missing file gives an empty state, and so does an
 * unreadable one. With `keep`, the unreadable file is kept as state.json.bad.
 * @param {string} directory the update directory
 * @param {{ keep?: boolean, log?: (line: string) => void }} [options]
 */
export async function readState(directory, { keep = false, log = () => {} } = {}) {
  const file = stateFile(directory);
  try {
    const handle = await openRegularFile(file);
    try {
      if ((await handle.stat()).size > limit) throw new Error('it is too large');
      return parseState(await handle.readFile('utf8'));
    } finally { await handle.close(); }
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyState();
    log(`The state file ${file} is not readable (${error instanceof Error ? error.message : String(error)}). It counts as empty.`);
    if (keep) {
      try {
        await lstat(file);
        await rm(`${file}.bad`, { recursive: true, force: true });
        await rename(file, `${file}.bad`);
      } catch (failure) { log(`The state file could not be kept as state.json.bad: ${failure instanceof Error ? failure.message : String(failure)}`); }
    }
    return emptyState();
  }
}

/** Writes the state atomically: a new temporary file with mode 0600, then a rename. */
export async function writeState(directory, state) {
  const file = stateFile(directory), temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(state, null, 2) + '\n');
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** The state after the version became ready: it is the active one. */
export const withActive = (state, version) => ({ ...state, active: version });
/** The state with the version blocked. */
export const withBlocked = (state, version, reason, now = Date.now()) => ({ ...state, blocked: { ...state.blocked, [version]: { reason, at: new Date(now).toISOString() } } });
