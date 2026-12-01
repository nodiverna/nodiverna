import { rm } from 'node:fs/promises';
import path from 'node:path';
import { PortalPackageError } from '../portal-package-verify.mjs';
import { checkPackage, imageFacts, PackageRefused } from './check.mjs';
import { createProcesses, exitCodeOf } from './child.mjs';
import { imageRoot, portalEnvironment } from './environment.mjs';
import { extractPackage, imageRunDirectory, runFolders } from './extract.mjs';
import { readState } from './state.mjs';
import { imageVersionOf, updateSupport } from './support.mjs';

// scripts/selfhost.mjs of the image runs its commands with the active package,
// so migrate, backup, restore, maintenance and the other commands match the
// version that runs: an older migrate would refuse a newer database.

const text = error => error instanceof Error ? error.message : String(error);

/**
 * The only commands that may run with the image version when a valid active
 * package cannot be used: migrate refuses a newer database before it changes
 * anything, and backup only runs pg_dump. Every other command stops, also one
 * that only the package knows: on the data of a newer version, the older code
 * could do damage.
 */
export const imageFallbackCommands = Object.freeze(['migrate', 'backup']);

/**
 * Runs `scripts/selfhost.mjs` of the active package with these arguments, the
 * same working directory and the same output, and returns its exit code. It
 * returns null when the caller must run the command itself: packages are not
 * supported here, no package is active, or a check refuses the active one.
 * The launcher ignores a refused package too, so the image version matches.
 * When the check cannot finish, or anything fails after it, the problem can be
 * only in this container, and the app can still run the package. Then the
 * command does not run and the result is 1, except for imageFallbackCommands,
 * which get null. Each of these cases writes one line.
 * A process that the launcher or a dispatch started has SERVERDESK_LAUNCHER=1
 * and never dispatches again.
 * It reads the store and the state file only; it never creates or changes them.
 * @param {{ args: string[], env?: Record<string, string | undefined> }} input the other options are for tests
 * @returns {Promise<number | null>}
 */
export async function dispatchCommand({
  args, env = process.env, imageDirectory = imageRoot, runDirectory = imageRunDirectory, signals = process,
  device, facts, log = line => console.error(`ServerDesk: ${line}`), stdio = 'inherit',
}) {
  if (env.SERVERDESK_LAUNCHER === '1') return null;
  const support = updateSupport({ env, ...(device ? { device } : {}) });
  if (!support.supported) return null;
  const { active: version, blocked } = await readState(support.directory, { log });
  if (!version) return null;
  const imageVersion = imageVersionOf(env), processes = createProcesses(signals);
  const notUsed = (error, reason, imageRuns) => {
    if (processes.requested) return exitCodeOf({ code: null, signal: processes.requested });
    const problem = `(${reason}): ${text(error).replace(/\.$/, '')}.`;
    if (imageRuns) {
      log(`The package ${version} is not used for this command ${problem} The image version ${imageVersion} runs it.`);
      return null;
    }
    log(`The active package ${version} cannot be used for this command ${problem} The command did not run.`);
    return 1;
  };
  const fallback = imageFallbackCommands.includes(args[0]);
  let folder = null;
  try {
    let selected;
    try {
      selected = await checkPackage({ directory: support.directory, name: version, facts: facts ?? imageFacts(imageDirectory, imageVersion), blocked });
    } catch (error) {
      const refused = error instanceof PackageRefused || error instanceof PortalPackageError;
      return notUsed(error, refused ? error.reason : 'unreadable', refused || fallback);
    }
    try {
      folder = await extractPackage({ package: selected, runDirectory, folder: runFolders.tools, processes });
    } catch (error) {
      return notUsed(error, error instanceof PortalPackageError ? error.reason : 'extractFailed', fallback);
    }
    let result;
    try {
      result = await processes.start(process.execPath, [path.join(folder, 'scripts', 'selfhost.mjs'), ...args], {
        env: portalEnvironment({ env, imageDirectory, version, selfUpdate: support.reason }), stdio,
      }).exited;
      // The process never started, so nothing of the command ran.
      if (result.error) throw result.error;
    } catch (error) {
      return notUsed(error, 'startFailed', fallback);
    }
    return exitCodeOf(result);
  } finally {
    processes.close();
    if (folder) await rm(folder, { recursive: true, force: true }).catch(error => log(`The temporary folder ${folder} could not be removed: ${text(error)}`));
  }
}
