import { sql } from './database.mjs';
import { comparePortalVersions } from './portal-version.mjs';
import { baseVersionSource } from './release-version.mjs';

/**
 * The portal releases of the release check (docs/self-hosting.md, "Portal
 * updates"). Each check that reads the GitHub release list
 * (runtime/release-import.mjs) also takes the stable portal releases vX.Y.Z from
 * that list. It sends no request of its own and downloads nothing. The portal
 * stores the 10 highest versions with their notes, only for display: nothing
 * here decides which code runs. It stores no URL from GitHub. Settings → Portal
 * update shows the result (lib/server/portal-releases.ts).
 */

export const portalReleaseLimits = Object.freeze({ stored: 10, notes: 20_000 });

// Only vX.Y.Z: a dev, edge or pre-release tag never matches, and no setting changes this.
const portalTagPattern = new RegExp(`^v(${baseVersionSource})$`);
/** The tag of a portal version. */
export const portalReleaseTag = version => `v${version}`;
/** Sorts portal versions from the highest to the lowest. */
export const highestPortalVersionFirst = (left, right) => comparePortalVersions(right, left) ?? 0;

/**
 * The notes of a release as text with LF line ends, cut at a line end to at
 * most 20,000 characters. A first line that is longer is cut inside.
 * PostgreSQL text cannot hold a NUL character, so it is left out.
 */
function releaseNotes(body) {
  const text = (typeof body === 'string' ? body : '').replaceAll('\r\n', '\n').replaceAll('\0', '');
  if (text.length <= portalReleaseLimits.notes) return { notes: text, notesTruncated: false };
  const lineEnd = text.lastIndexOf('\n', portalReleaseLimits.notes);
  const cut = text.slice(0, lineEnd > 0 ? lineEnd : portalReleaseLimits.notes);
  // A cut inside a line must not leave half of a surrogate pair.
  return { notes: cut.replace(/[\uD800-\uDBFF]$/, ''), notesTruncated: true };
}

/**
 * The portal releases of a GitHub release list, the highest version first:
 * published releases (no draft, no pre-release) with a tag vX.Y.Z, each
 * version once.
 * @param {any[]} list
 * @returns {{version: string, publishedAt: number | null, notes: string, notesTruncated: boolean}[]}
 */
export function portalReleasesOf(list) {
  const releases = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object' || item.draft !== false || item.prerelease !== false || typeof item.tag_name !== 'string') continue;
    const version = portalTagPattern.exec(item.tag_name)?.[1];
    if (!version || releases.has(version)) continue;
    const publishedAt = Date.parse(typeof item.published_at === 'string' ? item.published_at : '');
    releases.set(version, { version, publishedAt: Number.isFinite(publishedAt) ? publishedAt : null, ...releaseNotes(item.body) });
  }
  return [...releases.values()].sort((left, right) => highestPortalVersionFirst(left.version, right.version));
}

/**
 * Stores the portal releases of a list that was read at `readAt`, in one
 * transaction. `assertLease` checks the lease of the check there and throws
 * without it. After a complete list, exactly its 10 highest versions stay, and
 * checked_at is `readAt`. A list that was cut at the page limit only adds and
 * updates rows: a stored version goes only when 10 higher ones are known.
 * @param {any} database
 * @param {{list: any[], complete: boolean, readAt: number, assertLease: (tx: any) => Promise<void>}} input
 */
export async function storePortalReleases(database, { list, complete, readAt, assertLease }) {
  const listed = portalReleasesOf(list);
  await database.transaction(async tx => {
    await assertLease(tx);
    const stored = (await tx.query(sql`SELECT version FROM portal_releases`)).map(row => row.version);
    const known = new Set([...listed.map(release => release.version), ...(complete ? [] : stored)]);
    const kept = new Set([...known].sort(highestPortalVersionFirst).slice(0, portalReleaseLimits.stored));
    for (const version of stored) if (!kept.has(version)) await tx.exec(sql`DELETE FROM portal_releases WHERE version=${version}`);
    for (const { version, publishedAt, notes, notesTruncated } of listed) {
      if (!kept.has(version)) continue;
      await tx.exec(sql`INSERT INTO portal_releases(version,published_at,notes,notes_truncated) VALUES(${version},${publishedAt},${notes},${notesTruncated})
        ON CONFLICT (version) DO UPDATE SET published_at=excluded.published_at,notes=excluded.notes,notes_truncated=excluded.notes_truncated`);
    }
    if (complete) await tx.exec(sql`INSERT INTO portal_update_state(id,checked_at) VALUES(1,${readAt}) ON CONFLICT (id) DO UPDATE SET checked_at=excluded.checked_at`);
  });
}
