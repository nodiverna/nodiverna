import { comparePortalVersions } from '../portal-version.mjs';
import { checkPackage } from './check.mjs';
import { storeEntries } from './store.mjs';

// The selection: every entry of the store is checked, and the valid packages
// come back with the highest version first. All of them are newer than the image.

const text = error => error instanceof Error ? error.message : String(error);

/**
 * @param {{ directory: string, facts: any, blocked: Record<string, { reason: string }>, log: (line: string) => void }} input
 * @returns {Promise<{ valid: Awaited<ReturnType<typeof checkPackage>>[], skipped: { version: string, reason: string }[] }>}
 */
export async function selectPackages({ directory, facts, blocked, log }) {
  const valid = [], skipped = [];
  for (const name of await storeEntries(directory)) {
    try {
      valid.push(await checkPackage({ directory, name, facts, blocked }));
    } catch (error) {
      // The name comes from the volume: JSON text keeps it on one log line.
      const version = JSON.stringify(name).slice(1, -1).slice(0, 100), reason = error?.reason ?? 'unreadable';
      skipped.push({ version, reason });
      log(`The package ${version} is ignored (${reason}): ${text(error)}`);
    }
  }
  return { valid: valid.sort((a, b) => comparePortalVersions(b.version, a.version) ?? 0), skipped };
}
