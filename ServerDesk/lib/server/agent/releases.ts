import {createPublicKey,verify} from 'node:crypto';
import {z} from 'zod';
import {HttpError,now} from '../context';
import publisher from '../../release-publisher.json';
import {changelogSchema,manifestSchema} from '../../../runtime/release-schema.mjs';
import {isReleaseDownloadPath,releaseFileEntries,releaseManifestForm} from '../../../runtime/release-manifest.mjs';
import {compareReleaseRank,isDevVersion} from '../../../runtime/release-version.mjs';
import {minPortalVersionOf,portalBuild,portalTooOld} from '../../../runtime/portal-version.mjs';
import {commitAll,db,jsonText,sql,type Queryable} from '../db';
import type {SqlGuard} from '../identity/access';
// The catalog of agent releases. The import (runtime/release-import.mjs) is
// the only writer of agent_releases: it writes the release row and its file
// rows in one transaction. The catalog lists a row only when the portal serves
// every file of its manifest (agent_release_files), so each listed release can
// be installed and deployed from this portal. A dev build (X.Y.Z-dev.<sha7>,
// runtime/release-version.mjs) is listed with dev true but never becomes the
// latest release: new installations, the bootstrap and the EXE download never
// use one. The same holds for a release that needs a newer portal (portalTooOld):
// it is stored and listed, but no update, installation or deploy uses it. The
// minimum comes from the signed manifest and is compared with the version that
// runs now (runtime/portal-version.mjs), never stored, so a portal update makes
// the release usable without a new import. A delete (release-deletion.ts) removes the rows; agent_release_states
// holds only the deactivated releases.
// Generated alongside the native Agent's embedded release-public.pem. No
// runtime configuration can replace this trust pin.
export const releasePublicKey:string=publisher.publicKey;
// The manifest schema is shared with the import (runtime/release-schema.mjs).
export {manifestSchema};
export type ReleaseManifest=z.infer<typeof manifestSchema>;
export type Release={id:string;version:string;manifest:string;signature:string;sha256:string;size:number;createdAt:number};
/** dev: a dev pre-release X.Y.Z-dev.<sha7>; it is never latest. portalTooOld: it needs a newer portal (minPortalVersion); never latest either. */
export type ReleaseSummary=Release&{active:boolean;latest:boolean;dev:boolean;minPortalVersion:string;portalTooOld:boolean;changelog:z.infer<typeof changelogSchema>|null};
/** The signed envelope of one release: the path form, valid on every origin. */
export type ReleaseEnvelopes={path:Release};
type FileRow={release_id:string;path:string;size:number|string;sha256:string};
/** The path below /downloads/ of a file entry of a verified manifest. */
export function releaseFilePath(file:{path?:string}):string{return String(file.path);}
function releaseManifest(manifest:string){
 if(typeof manifest!=='string'||manifest.length>8192)throw new HttpError('apiError.release.invalid');
 let raw:unknown,parsed;try{raw=JSON.parse(manifest);parsed=manifestSchema.safeParse(raw);}catch{throw new HttpError('apiError.release.invalidManifest');}
 if(!parsed.success)throw new HttpError('apiError.release.invalidReleaseManifest');
 // Only the path form: entries with both keys, with none, with a URL or of both forms are invalid.
 let form:'path'|'url';try{form=releaseManifestForm(raw);}catch{throw new HttpError('apiError.release.invalidReleaseManifest');}
 if(form!=='path')throw new HttpError('apiError.release.invalidReleaseManifest');
 if(releaseFileEntries(parsed.data).some(file=>!isReleaseDownloadPath(file.path)))throw new HttpError('apiError.release.downloadPath');
 if(Number(parsed.data.version.split('.')[0])>=4&&(parsed.data.layout!=='single-exe'||!parsed.data.exe))throw new HttpError('apiError.release.nativeNeedsSignedExe');
 if(parsed.data.exe?.parts&&parsed.data.exe.parts.reduce((n,p)=>n+p.size,0)!==parsed.data.exe.size)throw new HttpError('apiError.release.exePartsSize');
 return parsed.data;
}
/** A path-form manifest signed by the pinned publisher; the same bytes verify on every origin. */
export function verifiedRelease(manifest:string,signature:string){const parsed=releaseManifest(manifest);if(typeof signature!=='string'||!signature||signature.length>256||Buffer.from(signature,'base64').toString('base64')!==signature)throw new HttpError('apiError.release.invalid');if(!verify('sha256',Buffer.from(manifest),createPublicKey(releasePublicKey),Buffer.from(signature,'base64')))throw new HttpError('apiError.release.signatureInvalid');return parsed;}
function assertReleaseMetadata(fixed:Omit<Release,'signature'>,manifest:ReleaseManifest){if(fixed.version!==manifest.version||fixed.sha256!==manifest.sha256||fixed.size!==manifest.size||manifest.parts&&manifest.parts.reduce((size,part)=>size+part.size,0)!==manifest.size)throw new HttpError('apiError.release.metadataMismatch');}
/** Whether every file of the manifest has a file row of this release with its size and SHA-256. */
function served(manifest:ReleaseManifest,files:FileRow[]){
 return releaseFileEntries(manifest).every(entry=>files.some(file=>file.path===entry.path&&Number(file.size)===entry.size&&file.sha256===entry.sha256));
}
/** The verified manifest of a stored row, or null when the catalog does not list it. */
function listable(release:Release,files:FileRow[]):ReleaseManifest|null{
 try{const manifest=verifiedRelease(release.manifest,release.signature);assertReleaseMetadata(release,manifest);return served(manifest,files)?manifest:null;}catch{return null;}
}
const releaseColumns=sql`r.id,r.version,r.manifest,r.signature,r.sha256,r.size,r.created_at AS "createdAt"`;
const toRelease=(row:Release):Release=>({...row,size:Number(row.size),createdAt:Number(row.createdAt)});
async function fileRows(database:Queryable,ids:string[]){
 if(!ids.length)return new Map<string,FileRow[]>();
 const rows=await database.query<FileRow>(sql`SELECT release_id,path,size,sha256 FROM agent_release_files WHERE release_id IN (SELECT value FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`);
 const byRelease=new Map<string,FileRow[]>();for(const row of rows)byRelease.set(row.release_id,[...byRelease.get(row.release_id)??[],row]);
 return byRelease;
}
/** By rank (a release above a dev build of its base), then the newest first. */
function newest(left:Release,right:Release){return (compareReleaseRank(right.version,left.version)??0)||right.createdAt-left.createdAt||left.id.localeCompare(right.id);}
/**
 * The catalog: the stored releases whose signature verifies and whose files
 * are all served, the highest rank first. The latest release is the active one
 * with the highest rank that is not a dev build and that this portal is new
 * enough for (ties: the newest). A delete reads it in its own transaction
 * (`database`).
 */
export async function releases(database:Queryable=db()):Promise<ReleaseSummary[]>{
 const rows=(await database.query<Release>(sql`SELECT ${releaseColumns} FROM agent_releases r ORDER BY r.created_at DESC LIMIT 100`)).map(toRelease);
 const files=await fileRows(database,rows.map(row=>row.id));
 const disabled=new Set((await database.query<{release_id:string}>(sql`SELECT release_id FROM agent_release_states`)).map(row=>row.release_id));
 const build=portalBuild();
 const catalog=rows.flatMap(release=>{
  const manifest=listable(release,files.get(release.id)??[]);if(!manifest)return [];
  const minPortalVersion=minPortalVersionOf(manifest);
  return [{...release,active:!disabled.has(release.id),latest:false,dev:isDevVersion(release.version),minPortalVersion,portalTooOld:portalTooOld(minPortalVersion,build),changelog:manifest.changelog??null}];
 }).sort(newest);
 const latest=catalog.find(release=>release.active&&!release.dev&&!release.portalTooOld);if(latest)latest.latest=true;return catalog;
}
/** A stored release of either kind; verified: it passes the checks of its catalog. */
export type StoredReleaseCheck={id:string;version:string;createdAt:number;verified:boolean};
/** Every stored agent release, without the limit of the catalog, with the result of the catalog's own checks. */
export async function checkedReleases():Promise<StoredReleaseCheck[]>{
 const rows=(await db().query<Release>(sql`SELECT ${releaseColumns} FROM agent_releases r`)).map(toRelease),files=await fileRows(db(),rows.map(row=>row.id));
 return rows.map(release=>({id:release.id,version:release.version,createdAt:release.createdAt,verified:listable(release,files.get(release.id)??[])!==null}));
}
/** The latest release of the catalog (never a dev build, never one that needs a newer portal), or null when there is none. */
export async function latestRelease():Promise<Release|null>{
 const latest=(await releases()).find(release=>release.latest);if(!latest)return null;
 return {id:latest.id,version:latest.version,manifest:latest.manifest,signature:latest.signature,sha256:latest.sha256,size:latest.size,createdAt:latest.createdAt};
}
/** How long GET /Agent-v3-release.json serves the latest release from this process's cache. */
export const bootstrapReleaseTtlMs=30_000;
let bootstrapRelease:{at:number;value:Promise<Release|null>}|null=null;
/**
 * The latest release for the unauthenticated GET /Agent-v3-release.json only:
 * at most one catalog read (releases(), a signature check per row) per process
 * every 30 s. Concurrent requests share the read in flight. No release (null)
 * is cached too; a failed read is not, so the next request reads again. A new
 * import shows within the TTL. latestRelease() and its other callers stay
 * uncached.
 */
export function bootstrapLatestRelease():Promise<Release|null>{
 const time=now();
 if(bootstrapRelease&&time>=bootstrapRelease.at&&time-bootstrapRelease.at<bootstrapReleaseTtlMs)return bootstrapRelease.value;
 const entry={at:time,value:latestRelease()};
 bootstrapRelease=entry;
 entry.value.catch(()=>{if(bootstrapRelease===entry)bootstrapRelease=null;});
 return entry.value;
}
/** Drops this process's bootstrap answer, after the commit of a delete: the next request reads the catalog again. */
export function clearBootstrapRelease():void{bootstrapRelease=null;}
/**
 * One release with its signed envelope, for the deploy. A release that the
 * catalog does not list is not found; a disabled one is gone; one that needs a
 * newer portal answers portalTooOld with its minimum version.
 */
export async function releaseEnvelopes(id:string):Promise<ReleaseEnvelopes&{release:Release}>{
 const disabled=await db().one(sql`SELECT release_id FROM agent_release_states WHERE release_id=${id}`);
 // Campaign identities remain resolvable after they leave the newest-100 list.
 const stored=await db().one<Release>(sql`SELECT ${releaseColumns} FROM agent_releases r WHERE r.id=${id}`);
 const release=stored?toRelease(stored):null,manifest=release&&listable(release,(await fileRows(db(),[id])).get(id)??[]);
 if(!release||!manifest)throw new HttpError('apiError.release.notFound');
 if(disabled)throw new HttpError('apiError.release.disabled');
 const minimum=minPortalVersionOf(manifest);
 if(portalTooOld(minimum))throw new HttpError('apiError.release.portalTooOld',{version:minimum});
 return {release,path:release};
}
export async function releaseById(id:string):Promise<Release>{return (await releaseEnvelopes(id)).release;}
/** Whether a planned update job carries a release that needs a newer portal now, by the manifest in its parameters. */
export function updateJobPortalTooOld(parameters:unknown):boolean{
 try{return portalTooOld(minPortalVersionOf(JSON.parse((parameters as {manifest:string}).manifest)));}catch{return false;}
}
/**
 * Deactivates one release and cancels its planned updates. `changed` gives the
 * error when nothing was written because something changed meanwhile.
 */
export async function disableRelease(id:string,actor:string,authorization:SqlGuard,changed:()=>Promise<HttpError>){
 const catalog=await releases(),release=catalog.find(item=>item.id===id);if(!release)throw new HttpError('apiError.release.notFound');
 if(release.latest)throw new HttpError('apiError.release.latestStays');
 const time=now(),admitted=sql`${authorization} AND EXISTS (SELECT 1 FROM agent_releases WHERE id=${id})`;
 const written=await commitAll([
  sql`INSERT INTO agent_release_states (release_id,state,updated_at,updated_by) SELECT ${id},'disabled',${time},${actor} WHERE ${admitted} ON CONFLICT(release_id) DO UPDATE SET updated_at=excluded.updated_at,updated_by=excluded.updated_by`,
  // A planned update must not begin after deactivation. Already dispatched
  // updates retain their exact signed envelope and finish safely.
  sql`UPDATE jobs SET state='cancelled',parameters='{}',result='serverMessage.release.disabled',last_progress=${time} WHERE action='agent-update' AND state='pending' AND ${jsonText(sql`parameters`,'releaseId')}=${id} AND EXISTS (SELECT 1 FROM agent_release_states WHERE release_id=${id} AND updated_at=${time} AND updated_by=${actor}) AND ${authorization}`,
 ]);
 if(!written[0].rowCount)throw await changed();
 return {release,cancelledJobs:written[1].rowCount};
}
