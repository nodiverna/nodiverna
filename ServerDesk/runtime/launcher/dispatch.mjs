import { rm } from 'node:fs/promises';
import path from 'node:path';
import { checkPackage, imageFacts } from './check.mjs';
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
 * Runs `scripts/selfhost.mjs` of the active package with these arguments, the
 * same working directory and the same output, and returns its exit code. It
 * returns null when the caller must run the command itself: packages are not
 * supported here, no package is active, or the active one fails a check or
 * cannot be extracted. A process that the launcher or a dispatch started has
 * SERVERDESK_LAUNCHER=1 and never dispatches again.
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
  let folder = null;
  try {
    try {
      const selected = await checkPackage({ directory: support.directory, name: version, facts: facts ?? imageFacts(imageDirectory, imageVersion), blocked });
      folder = await extractPackage({ package: selected, runDirectory, folder: runFolders.tools, processes });
    } catch (error) {
      if (processes.requested) return exitCodeOf({ code: null, signal: processes.requested });
      log(`The package ${version} is not used for this command (${error?.reason ?? 'extractFailed'}): ${text(error).replace(/\.$/, '')}. The image version ${imageVersion} runs it.`);
      return null;
    }
    const { exited } = processes.start(process.execPath, [path.join(folder, 'scripts', 'selfhost.mjs'), ...args], {
      env: portalEnvironment({ env, imageDirectory, version, selfUpdate: support.reason }), stdio,
    });
    const result = await exited;
    if (result.error) log(`The command could not start: ${result.error.message}`);
    return exitCodeOf(result);
  } finally {
    processes.close();
    if (folder) await rm(folder, { recursive: true, force: true }).catch(error => log(`The temporary folder ${folder} could not be removed: ${text(error)}`));
  }
}
