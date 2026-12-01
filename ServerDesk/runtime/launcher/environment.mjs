import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { imageVersionOf } from './support.mjs';

// The environment of the processes that the launcher and the dispatch start.

/** The root of the image tree (/app): the parent of runtime/launcher/. */
export const imageRoot = fileURLToPath(new URL('../../', import.meta.url));

// These variables can hold a relative path. It always means a path below the
// app folder of the image, also for a package: its own folder is temporary, so
// files below it would be lost with the next start.
const pathVariables = ['OBJECT_STORAGE_PATH', 'BACKUP_DIRECTORY', 'AGENT_JOB_SIGNING_KEY_FILE', 'PORTAL_CA_FILE', 'PG_BIN_DIR'];

/**
 * @param {{ env: Record<string, string | undefined>, imageDirectory: string, version: string, selfUpdate: string }} input
 *   version: the version that runs; selfUpdate: `supported` or the reason against it
 */
export function portalEnvironment({ env, imageDirectory, version, selfUpdate }) {
  const result = { ...env };
  for (const name of pathVariables) if (result[name]) result[name] = path.resolve(imageDirectory, result[name]);
  return { ...result, SERVERDESK_VERSION: version, SERVERDESK_IMAGE_VERSION: imageVersionOf(env), SERVERDESK_LAUNCHER: '1', SERVERDESK_SELF_UPDATE: selfUpdate };
}
