// The stored portal releases (docs/self-hosting.md, "Portal updates") and how the
// running version compares with them. The release check writes the rows
// (runtime/portal-releases.mjs). The page (./portal-update.ts) and the console
// notice read them here.
import {db,sql} from './db';
import {highestPortalVersionFirst} from '../../runtime/portal-releases.mjs';
import {comparePortalVersions,portalBuild,portalVersionStep} from '../../runtime/portal-version.mjs';

export type PortalBuild=ReturnType<typeof portalBuild>;
export type PortalVersionStep=NonNullable<ReturnType<typeof portalVersionStep>>;
export type PortalUpdateState='available'|'current'|'development'|'unknown';
/** A newer version and the step from the running version to it. */
export type PortalUpdateOffer={version:string;step:PortalVersionStep};

/** The versions higher than the running release, in the order of `versions`; none for a build that is no release. */
export const higherPortalVersions=<T extends {version:string}>(build:PortalBuild,releases:readonly T[]):T[]=>
 build.kind==='release'?releases.filter(release=>comparePortalVersions(release.version,build.version)===1):[];

/**
 * development: an edge, dev or unknown build has no order. available: a higher
 * version is stored, also when no list was read completely yet. unknown: no
 * list was read completely, or no release is stored, so nothing says that the
 * version is current.
 */
export function portalUpdateState(build:PortalBuild,releases:readonly {version:string}[],checkedAt:number|null):PortalUpdateState{
 if(build.kind!=='release')return 'development';
 if(higherPortalVersions(build,releases).length)return 'available';
 return checkedAt===null||!releases.length?'unknown':'current';
}

export type StoredPortalRelease={version:string;publishedAt:number|null;notes:string;notesTruncated:boolean};
type ReleaseRow={version:string;published_at:number|null;notes:string;notes_truncated:boolean};
/** The stored releases, the highest version first, and when a check last read the whole list. */
export async function storedPortalReleases():Promise<{releases:StoredPortalRelease[];checkedAt:number|null}>{
 const [rows,state]=await Promise.all([
  db().query<ReleaseRow>(sql`SELECT version,published_at,notes,notes_truncated FROM portal_releases`),
  db().one<{checked_at:number}>(sql`SELECT checked_at FROM portal_update_state WHERE id=1`),
 ]);
 const releases=rows.map(row=>({version:row.version,publishedAt:row.published_at===null?null:Number(row.published_at),notes:row.notes,notesTruncated:row.notes_truncated}));
 return {releases:releases.sort((left,right)=>highestPortalVersionFirst(left.version,right.version)),checkedAt:state?Number(state.checked_at):null};
}

/**
 * The newest version for the Owner notice of the console, or null while none is
 * higher. It reads only the versions, without the notes, and nothing for a
 * build that is no release.
 */
export async function consolePortalUpdate(build:PortalBuild=portalBuild()):Promise<PortalUpdateOffer|null>{
 if(build.kind!=='release')return null;
 const rows=await db().query<{version:string}>(sql`SELECT version FROM portal_releases`);
 const [newest]=higherPortalVersions(build,rows).sort((left,right)=>highestPortalVersionFirst(left.version,right.version));
 const step=newest&&portalVersionStep(build.version,newest.version);
 return newest&&step?{version:newest.version,step}:null;
}
