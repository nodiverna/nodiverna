import { compareReleaseRank, isBaseVersion } from './release-version.mjs';

// The version of this portal (docs/self-hosting.md, "Agent releases from
// GitHub"). The one source is the environment variable SERVERDESK_VERSION, which
// the image build sets from the vX.Y.Z tag (Dockerfile, scripts/app-release.mjs);
// package.json has no release version. It says which agent releases work with
// this portal, and whether a newer portal release exists ("Portal updates"). It
// is not a security check: whoever runs the container can change it.
// Plain JavaScript without packages: the sign and release jobs of the agent
// workflow run it without a package install.

/**
 * The first published portal version. It is the minimum of every agent release
 * whose signed manifest has no minPortalVersion.
 */
export const firstPortalVersion = '0.1.0';

const edgePattern = /^edge-[0-9a-f]{7}$/;
const devPattern = /^dev(?:-[0-9a-f]{7})?$/;

/**
 * The version and the kind of this portal: a release X.Y.Z, an edge image
 * edge-<sha7>, or a dev build (dev-<sha7>, dev, or no value). Any other value is
 * unknown, and its raw text is never returned.
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ version: string, kind: 'release' | 'edge' | 'dev' | 'unknown' }}
 */
export function portalBuild(env = process.env) {
  const value = env.SERVERDESK_VERSION;
  if (value === undefined || value === '') return { version: 'dev', kind: 'dev' };
  if (isBaseVersion(value)) return { version: value, kind: 'release' };
  if (edgePattern.test(value)) return { version: value, kind: 'edge' };
  if (devPattern.test(value)) return { version: value, kind: 'dev' };
  return { version: 'unknown', kind: 'unknown' };
}

/**
 * The version text of portalBuild.
 * @param {Record<string, string | undefined>} [env]
 */
export const portalVersion = (env = process.env) => portalBuild(env).version;

/**
 * The order of two portal versions: -1, 0 or 1, as numbers per part, or null
 * when one side is not X.Y.Z.
 * @param {unknown} left
 * @param {unknown} right
 * @returns {-1|0|1|null}
 */
export const comparePortalVersions = (left, right) => isBaseVersion(left) && isBaseVersion(right) ? compareReleaseRank(left, right) : null;

/**
 * The step between two portal versions: the first part that differs (major,
 * minor or patch), or null when they are equal or one side is not X.Y.Z.
 * @param {unknown} left
 * @param {unknown} right
 * @returns {'major'|'minor'|'patch'|null}
 */
export function portalVersionStep(left, right) {
  if (!isBaseVersion(left) || !isBaseVersion(right)) return null;
  const a = String(left).split('.'), b = String(right).split('.');
  if (a[0] !== b[0]) return 'major';
  if (a[1] !== b[1]) return 'minor';
  return a[2] === b[2] ? null : 'patch';
}

/**
 * The minimum portal version of a signed agent manifest, always X.Y.Z. Without
 * the field it is firstPortalVersion.
 * @param {{ minPortalVersion?: string }} manifest
 */
export const minPortalVersionOf = manifest => manifest.minPortalVersion ?? firstPortalVersion;

/**
 * The one rule for "the portal is too old": the portal runs a release, and that
 * version is lower than the minimum. An edge, dev or unknown version has no
 * order, so such a portal is never too old.
 * @param {string} minimum
 * @param {{ version: string, kind: string }} [build]
 */
export const portalTooOld = (minimum, build = portalBuild()) => build.kind === 'release' && comparePortalVersions(build.version, minimum) === -1;
