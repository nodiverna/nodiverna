import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { verifyPortalArchive } from '../portal-package-verify.mjs';

// Extracts a checked package. The run directory is in the container and not on
// the data volume. The archive is copied there and hashed again during the copy,
// and tar reads only this copy: another process that can write to the volume
// cannot change the archive between the check and the extraction.

/** The run directory of the image (Dockerfile): outside /data, owned by node. */
export const imageRunDirectory = '/var/lib/nodiverna/run';
/** The subfolder of the app that runs, and the one of the command line tools. */
export const runFolders = Object.freeze({ app: 'app', tools: 'tools' });

/** Removes the folders of earlier starts of the app. */
export const clearAppFolders = runDirectory => rm(path.join(runDirectory, runFolders.app), { recursive: true, force: true });

/**
 * Extracts the package into a new folder with mode 0700 and returns its path.
 * A failure leaves no folder behind.
 * @param {{ package: { archive: string, manifest: any, version: string }, runDirectory: string, folder: string, processes: ReturnType<typeof import('./child.mjs').createProcesses> }} input
 */
export async function extractPackage({ package: selected, runDirectory, folder, processes }) {
  const parent = path.join(runDirectory, folder);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const target = await mkdtemp(path.join(parent, `${selected.version}-`)), copy = `${target}.tar.gz`;
  try {
    await verifyPortalArchive({ file: selected.archive, manifest: selected.manifest, copyTo: copy });
    const archive = await open(copy, 'r');
    try {
      // tar reads standard input and writes to its working directory, so no path is an argument.
      const { child, closed } = processes.start('tar', ['-xzf', '-', '--no-same-owner'], { cwd: target, stdio: [archive.fd, 'ignore', 'pipe'] });
      let output = '';
      child.stderr?.on('data', chunk => { output = (output + chunk).slice(-500); });
      const { code, error } = await closed;
      if (error || code !== 0) throw new Error(`tar could not extract the package ${selected.version}: ${(error?.message ?? output.trim().replace(/\s+/g, ' ')) || `exit code ${code}`}`);
    } finally { await archive.close(); }
    return target;
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(copy, { force: true });
  }
}
