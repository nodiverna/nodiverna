// Settings → Portal update (docs/self-hosting.md, "Portal updates"): which
// version runs, which stable versions are newer, and Check now. Only global
// Owners. The check is the one of the release source
// (lib/server/agent/release-source.ts), which also stores the portal releases.
// Nothing here installs an update.
import {HttpError,now} from './context';
import {can} from './identity/policy/can';
import {portalReleaseTag} from '../../runtime/portal-releases.mjs';
import {portalBuild,portalVersionStep} from '../../runtime/portal-version.mjs';
import {releaseRepository} from '../../runtime/release-import.mjs';
import {releaseCheckStatus,requestReleaseCheck,type ReleaseImportErrorKey,type ReleaseSourceState} from './agent/release-source';
import {higherPortalVersions,portalUpdateState,storedPortalReleases,type PortalBuild,type PortalUpdateState,type PortalVersionStep,type StoredPortalRelease} from './portal-releases';
import type {Viewer} from '../types';

export type PortalInstallKind='azure'|'quickstart'|'compose'|'unknown';
/** url: built from the fixed repository and the tag, never from an answer of GitHub. */
export type PortalReleaseView=StoredPortalRelease&{url:string};
export type PortalUpdateView={
 current:PortalBuild;state:PortalUpdateState;
 /** Higher than the running version, the newest first. A development build gets only the highest release, without a step. */
 releases:(PortalReleaseView&{step?:PortalVersionStep})[];
 /** The stored release of the running version. */
 installed:PortalReleaseView|null;
 check:{state:ReleaseSourceState;lastError:ReleaseImportErrorKey|null;checkedAt:number|null};
 install:PortalInstallKind;
};

/**
 * How this portal was installed: Azure Container Apps sets CONTAINER_APP_NAME
 * itself, and the Compose files set SERVERDESK_INSTALL_KIND. An older Compose
 * file sets nothing, so the kind is unknown.
 */
export function portalInstallKind(env:Readonly<Record<string,string|undefined>>=process.env):PortalInstallKind{
 if(env.CONTAINER_APP_NAME)return 'azure';
 const kind=env.SERVERDESK_INSTALL_KIND;
 return kind==='quickstart'||kind==='compose'?kind:'unknown';
}

const releaseView=({version,publishedAt,notes,notesTruncated}:StoredPortalRelease):PortalReleaseView=>
 ({version,publishedAt,notes,notesTruncated,url:`https://github.com/${releaseRepository}/releases/tag/${portalReleaseTag(version)}`});

async function portalUpdateView():Promise<PortalUpdateView>{
 const current=portalBuild(),[{releases,checkedAt},check]=await Promise.all([storedPortalReleases(),releaseCheckStatus(now())]);
 const state=portalUpdateState(current,releases,checkedAt),installed=releases.find(release=>release.version===current.version);
 return {
  current,state,
  releases:state==='development'?releases.slice(0,1).map(releaseView)
   :higherPortalVersions(current,releases).map(release=>({...releaseView(release),step:portalVersionStep(current.version,release.version)??undefined})),
  installed:installed?releaseView(installed):null,
  check:{...check,checkedAt},install:portalInstallKind(),
 };
}

/** 403 apiError.portalUpdate.ownerOnly unless the viewer is a global Owner. */
export async function requirePortalUpdateOwner(viewer:Viewer){if(!await can(viewer,'instance.owner'))throw new HttpError('apiError.portalUpdate.ownerOnly');}

/** GET /api/portal-update. Owners only. */
export async function portalUpdateStatus(viewer:Viewer):Promise<PortalUpdateView>{await requirePortalUpdateOwner(viewer);return portalUpdateView();}

/** Check now: the same request as on Agent releases. It changes nothing while a check waits or runs. */
export async function checkPortalUpdate(viewer:Viewer):Promise<PortalUpdateView>{await requestReleaseCheck(viewer);return portalUpdateView();}
