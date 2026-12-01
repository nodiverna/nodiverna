import { comparePortalVersions, firstPortalVersion } from '../runtime/portal-version.mjs';
import { isBaseVersion } from '../runtime/release-version.mjs';

// The one reader of the version values in the agent project file, for the plan
// (scripts/agent-release.mjs), the build (scripts/build-agent-v3.mjs) and the
// signing of a new build (scripts/sign-agent-release.mjs). <AgentMinPortalVersion>
// is the only place of the minimum portal version, for the CI and for local
// builds; a dev agent uses the same value. Node built-ins only: the sign job
// runs it without a package install.

/** The agent project file, relative to ServerDesk/. */
export const agentProjectFile = 'agent/v3/ServerDesk.Agent.csproj';

/**
 * The agent version X.Y.Z (<Version>) and the minimum portal version
 * (<AgentMinPortalVersion>: X.Y.Z, at least 0.1.0). Text in an XML comment does
 * not count, and each element may be there only once. A missing or wrong value
 * stops the caller with a message that names the property and the file.
 * @param {string} csproj the text of the project file
 * @returns {{ version: string, minPortalVersion: string }}
 */
export function readAgentProject(csproj) {
  const text = typeof csproj === 'string' ? csproj : '';
  const values = pattern => [...text.matchAll(pattern)].flatMap(match => match[1] === undefined ? [] : [match[1]]);
  const versions = values(/<!--[\s\S]*?-->|<Version>([^<]*)<\/Version>/g);
  if (!versions[0]) throw new Error(`Agent version missing in ${agentProjectFile}.`);
  if (versions.length > 1) throw new Error(`<Version> is set more than once in ${agentProjectFile}.`);
  if (!isBaseVersion(versions[0])) throw new Error(`Agent version "${versions[0]}" in ${agentProjectFile} must be X.Y.Z.`);
  const minimums = values(/<!--[\s\S]*?-->|<AgentMinPortalVersion>([^<]*)<\/AgentMinPortalVersion>/g);
  if (!minimums[0]) throw new Error(`<AgentMinPortalVersion> is missing in ${agentProjectFile}. Set it to the lowest portal version X.Y.Z that works with this agent.`);
  if (minimums.length > 1) throw new Error(`<AgentMinPortalVersion> is set more than once in ${agentProjectFile}.`);
  const order = comparePortalVersions(minimums[0], firstPortalVersion);
  if (order === null || order < 0) throw new Error(`<AgentMinPortalVersion> "${minimums[0]}" in ${agentProjectFile} must be X.Y.Z and at least ${firstPortalVersion}.`);
  return { version: versions[0], minPortalVersion: minimums[0] };
}
