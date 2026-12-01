// The release source of Settings → Agent releases (docs/self-hosting.md, "Agent
// releases from GitHub"): the Owner view, Check now, Import again for a deleted
// release, the scheduler entry for a requested check and the download of
// imported files. The check itself lives
// in runtime/release-import.mjs, shared with the maintenance and
// scripts/selfhost.mjs import-release; it reads the public repository without
// sign-in. Only global Owners see the source, ask for a check or turn on
// Import dev builds (dev pre-releases agent-vX.Y.Z-dev.<sha7>: the check imports
// them and device updates offer them; the latest release never is one).
import {releaseSourceAuditActions} from '../../audit-actions';
import {env} from 'cloudflare:workers';
import {HttpError,now} from '../context';
import {auditEvent,auditAfterChange} from '../audit';
import {can,viewerCanSql} from '../identity/policy/can';
import {mfaSessionFence} from '../identity/mfa';
import {commitAll,db,runSteps,sql} from '../db';
import type {Viewer} from '../../types';
import {isDevReleaseTag,isReleaseTag,releaseImportFailures,releaseRepository,runReleaseCheck,streamReleaseFile} from '../../../runtime/release-import.mjs';
import {checkedPluginReleases} from '../extensions/plugin-releases';
import {agentReleaseTag,deleteBlocks,deniedError,pluginReleaseTag,type DeleteBlocked,type ReleaseKind} from './release-deletion';
import {checkedReleases} from './releases';

export const releaseSourceAuditTarget='Agent releases';
export {releaseSourceAuditActions};
/** The view has at most this many failed imports, the newest first. A limit on the other lists would hide the only place to delete a release or to import it again. */
export const releaseSourceFailureLimit=30;

export type ReleaseImportFailure=(typeof releaseImportFailures)[number];
export type ReleaseImportErrorKey=`serverMessage.releaseImport.${ReleaseImportFailure}`;
export type ReleaseSourceState='idle'|'queued'|'running'|'failed';
/** kind plugin: a plugin release (tag plugin-<name>-vX.Y.Z, docs/agent-plugins.md). */
type ReleaseRow={tag:string;kind:ReleaseKind;version:string};
/**
 * A stored release. verified false: its catalog refuses it, for example after a
 * change of the publisher key. source null: the import row of its tag is not
 * the import of this release any more, so its source is not known.
 */
export type ReleaseImportRow=ReleaseRow&{releaseId:string;source:'github'|'folder'|null;importedAt:number;verified:boolean;deleteBlocked:DeleteBlocked};
export type ReleaseFailureRow=ReleaseRow&{source:'github'|'folder';reason:ReleaseImportErrorKey|null;attemptedAt:number};
/** A deleted release; reimportRequested: the next check imports it again. */
export type ReleaseDeletedRow=ReleaseRow&{deletedAt:number;reimportRequested:boolean};
export type ReleaseSourceView={
 repository:typeof releaseRepository;state:ReleaseSourceState;lastStartedAt:number|null;lastFinishedAt:number|null;lastError:ReleaseImportErrorKey|null;
 /** Import dev builds: the check also imports dev pre-releases, and device updates offer them. */
 devBuilds:boolean;
 imports:ReleaseImportRow[];failures:ReleaseFailureRow[];deleted:ReleaseDeletedRow[];
};

type SourceRow={lease_until:number|null;requested_at:number|null;last_started_at:number|null;last_finished_at:number|null;last_status:'ok'|'failed'|null;last_error:string|null;dev_builds:boolean};
type ImportRow={tag:string;kind:ReleaseKind;source:'github'|'folder';release_id:string};
type FailureRow=ReleaseRow&{source:'github'|'folder';reason:string|null;attempted_at:number};
type DeletedRow=ReleaseRow&{deleted_at:number;reimport_requested_at:number|null};
const num=(value:unknown)=>value===null||value===undefined?null:Number(value);
const failureKeys=new Set<string>(releaseImportFailures.map(reason=>`serverMessage.releaseImport.${reason}`));
const isFailureKey=(value:string|null):value is ReleaseImportErrorKey=>!!value&&failureKeys.has(value);
/**
 * The key of a stored reason: agent_release_imports.reason holds the bare
 * reason (rateLimited), agent_release_source.last_error the key. An unknown
 * value gives null (the view shows "—").
 */
export function releaseImportReasonKey(value:string|null):ReleaseImportErrorKey|null{
 if(value===null)return null;
 if(isFailureKey(value))return value;
 const key=`serverMessage.releaseImport.${value}`;
 return isFailureKey(key)?key:null;
}
const ownerOnly=()=>new HttpError('apiError.releaseSource.ownerOnly');
// The re-check after a refused commit asks the database again (fresh): a demoted Owner gets 403, not a conflict.
async function requireOwner(viewer:Viewer,fresh=false){if(!await can(viewer,'instance.owner',{fresh}))throw ownerOnly();}
/** 403 apiError.releaseSource.ownerOnly unless the viewer is a global Owner. */
export const requireReleaseSourceOwner=(viewer:Viewer)=>requireOwner(viewer);

/** The state on the page: running under a live lease, queued after a request newer than the last start. */
export function releaseSourceState(row:Pick<SourceRow,'lease_until'|'requested_at'|'last_started_at'|'last_status'>,time:number):ReleaseSourceState{
 if(num(row.lease_until)!==null&&Number(row.lease_until)>time)return 'running';
 const requested=num(row.requested_at),started=num(row.last_started_at);
 if(requested!==null&&(started===null||requested>started))return 'queued';
 return row.last_status==='failed'?'failed':'idle';
}

const sourceRow=async():Promise<SourceRow>=>{
 const row=await db().one<SourceRow>(sql`SELECT lease_until,requested_at,last_started_at,last_finished_at,last_status,last_error,dev_builds FROM agent_release_source WHERE id=1`);
 if(!row)throw new Error('agent_release_source is missing');
 return row;
};
const lastErrorOf=(row:SourceRow)=>isFailureKey(row.last_error)?row.last_error:null;
/** The state of the release check and the reason of its last failure, without the lists of the view (Settings → Portal update). */
export async function releaseCheckStatus(time:number):Promise<{state:ReleaseSourceState;lastError:ReleaseImportErrorKey|null}>{
 const row=await sourceRow();
 return {state:releaseSourceState(row,time),lastError:lastErrorOf(row)};
}

/**
 * Every stored release of both kinds, not verified first, then the newest. The
 * list starts from the stored releases: an import row only names the source, so
 * a failed check or folder import of the same tag never hides one.
 */
async function storedReleases(blocked:Awaited<ReturnType<typeof deleteBlocks>>):Promise<ReleaseImportRow[]>{
 const [agent,plugin,rows]=await Promise.all([
  checkedReleases(),checkedPluginReleases(),
  db().query<ImportRow>(sql`SELECT tag,kind,source,release_id FROM agent_release_imports WHERE status='imported' AND release_id IS NOT NULL`),
 ]);
 const imported=new Map(rows.map(row=>[row.tag,row]));
 return [
  ...agent.map(release=>({...release,kind:'agent' as const,tag:agentReleaseTag(release.version)})),
  ...plugin.map(release=>({...release,kind:'plugin' as const,tag:pluginReleaseTag(release.name,release.version)})),
 ].map(({id,kind,tag,version,createdAt,verified})=>{
  const row=imported.get(tag);
  return {tag,kind,version,releaseId:id,source:row?.kind===kind&&row.release_id===id?row.source:null,importedAt:createdAt,verified,deleteBlocked:blocked(kind,id)};
 }).sort((left,right)=>Number(left.verified)-Number(right.verified)||right.importedAt-left.importedAt||right.tag.localeCompare(left.tag)||left.releaseId.localeCompare(right.releaseId));
}

/**
 * The release source for an Owner: every stored release, the newest failed
 * imports and every deletion record. `blocked` reuses the answer of a caller
 * that already has it.
 */
export async function releaseSourceView(blocked?:Awaited<ReturnType<typeof deleteBlocks>>):Promise<ReleaseSourceView>{
 const [row,imports,failures,deleted]=await Promise.all([
  sourceRow(),
  (async()=>storedReleases(blocked??await deleteBlocks()))(),
  db().query<FailureRow>(sql`SELECT tag,kind,version,source,reason,attempted_at FROM agent_release_imports WHERE status='failed' ORDER BY attempted_at DESC,tag DESC LIMIT ${releaseSourceFailureLimit}`),
  db().query<DeletedRow>(sql`SELECT tag,kind,version,deleted_at,reimport_requested_at FROM release_deletions ORDER BY deleted_at DESC,tag DESC`),
 ]);
 return {
  repository:releaseRepository,state:releaseSourceState(row,now()),lastStartedAt:num(row.last_started_at),lastFinishedAt:num(row.last_finished_at),lastError:lastErrorOf(row),devBuilds:row.dev_builds===true,
  imports,
  failures:failures.map(({tag,kind,version,source,reason,attempted_at})=>({tag,kind,version,source,reason:releaseImportReasonKey(reason),attemptedAt:Number(attempted_at)})),
  deleted:deleted.map(({tag,kind,version,deleted_at,reimport_requested_at})=>({tag,kind,version,deletedAt:Number(deleted_at),reimportRequested:num(reimport_requested_at)!==null})),
 };
}

/**
 * Check now: asks for a check within about one minute, guarded by the live
 * Owner right in the same statement, with its audit row in the same commit.
 * Nothing changes while one is queued or running. A write of zero rows asks
 * the database again: a demoted Owner gets 403, a busy check the unchanged view.
 */
export async function requestReleaseCheck(viewer:Viewer):Promise<ReleaseSourceView>{
 await requireOwner(viewer);
 const time=now();
 const [update]=await commitAll([
  sql`UPDATE agent_release_source SET requested_at=${time} WHERE id=1
   AND (requested_at IS NULL OR (last_started_at IS NOT NULL AND requested_at<=last_started_at)) AND (lease_until IS NULL OR lease_until<=${time})
   AND (${viewerCanSql(viewer,'instance.owner')})`,
  ...auditEvent({actor:viewer.label,action:releaseSourceAuditActions.checkRequested,target:releaseSourceAuditTarget,guard:auditAfterChange,at:time}),
 ]);
 if(update.rowCount===0)await requireOwner(viewer,true);
 return releaseSourceView();
}

/**
 * Import again: marks the deletion record of `tag` and asks for a check, or
 * uses one that is already queued, with one audit row. The same transaction
 * checks the live Owner right and MFA session. Refused while a check runs
 * (that check has already read its requests) and for a dev build while Import
 * dev builds is off. A tag that is already requested changes nothing.
 */
export async function requestReleaseImport(request:Request,viewer:Viewer,tag:unknown):Promise<ReleaseSourceView>{
 if(!isReleaseTag(tag))throw new HttpError('apiError.request.invalid');
 const value=tag as string,owner=viewerCanSql(viewer,'instance.owner'),fence=await mfaSessionFence(request,viewer),time=now();
 const refused=await db().transaction(async(tx):Promise<'denied'|'apiError.release.notFound'|'apiError.releaseSource.checkRunning'|'apiError.releaseSource.devBuildsOff'|null>=>{
  if(!await tx.one(sql`SELECT 1 AS admitted WHERE (${owner}) AND (${fence})`))return 'denied';
  const record=await tx.one<{reimport_requested_at:number|null}>(sql`SELECT reimport_requested_at FROM release_deletions WHERE tag=${value}`);
  if(!record)return 'apiError.release.notFound';
  // The lock makes a check that starts now wait for this commit, and a running one refuse it.
  const source=await tx.one<{lease_until:number|null;dev_builds:boolean}>(sql`SELECT lease_until,dev_builds FROM agent_release_source WHERE id=1 FOR UPDATE`);
  if(!source)throw new Error('agent_release_source is missing');
  if(num(source.lease_until)!==null&&Number(source.lease_until)>time)return 'apiError.releaseSource.checkRunning';
  if(isDevReleaseTag(value)&&!source.dev_builds)return 'apiError.releaseSource.devBuildsOff';
  if(num(record.reimport_requested_at)!==null)return null;
  await runSteps(tx,[
   // Always later than the last start, so the request counts as queued.
   sql`UPDATE agent_release_source SET requested_at=GREATEST(${time}::bigint,COALESCE(last_started_at,0)+1) WHERE id=1 AND (requested_at IS NULL OR (last_started_at IS NOT NULL AND requested_at<=last_started_at))`,
   sql`UPDATE release_deletions SET reimport_requested_at=${time} WHERE tag=${value}`,
   ...auditEvent({actor:viewer.label,action:releaseSourceAuditActions.importRequested,target:value,guard:auditAfterChange,at:time}),
  ]);
  return null;
 });
 if(refused==='denied')throw await deniedError(request,viewer,'apiError.releaseSource.ownerOnly');
 if(refused)throw new HttpError(refused);
 return releaseSourceView();
}

/** Whether an Owner turned on Import dev builds; every release viewer may know it (GET /api/releases). */
export async function devBuildsEnabled():Promise<boolean>{
 const row=await db().one<{dev_builds:boolean}>(sql`SELECT dev_builds FROM agent_release_source WHERE id=1`);
 return row?.dev_builds===true;
}

/**
 * Import dev builds on or off, guarded by the live Owner right in the same
 * statement, with its audit row in the same commit. The current value again
 * writes nothing and adds no audit row. A write of zero rows asks the database
 * again: a demoted Owner gets 403, an unchanged switch the unchanged view.
 */
export async function setDevBuilds(viewer:Viewer,enabled:boolean):Promise<ReleaseSourceView>{
 await requireOwner(viewer);
 const time=now();
 const [update]=await commitAll([
  sql`UPDATE agent_release_source SET dev_builds=${enabled} WHERE id=1 AND dev_builds<>${enabled} AND (${viewerCanSql(viewer,'instance.owner')})`,
  ...auditEvent({actor:viewer.label,action:enabled?releaseSourceAuditActions.devBuildsOn:releaseSourceAuditActions.devBuildsOff,target:releaseSourceAuditTarget,guard:auditAfterChange,at:time}),
 ]);
 if(update.rowCount===0)await requireOwner(viewer,true);
 return releaseSourceView();
}

type Bindings={BUCKET:Parameters<typeof streamReleaseFile>[0]};
const bindings=()=>env as unknown as Bindings;

/**
 * The scheduler tick (instrumentation.ts): a check only when one was requested,
 * or once by itself on a fresh installation that never checked.
 */
export async function runRequestedReleaseCheck(time:number){
 const started=Date.now();
 return runReleaseCheck(db(),{trigger:'request',storage:bindings().BUCKET,clock:()=>time+Math.max(0,Date.now()-started)});
}

/**
 * GET /downloads/<file>: the file row of a stored agent release (a disabled one
 * still serves dispatched updates), else the file row of a plugin release
 * (active or disabled), or null. A deleted release has no file rows.
 */
export async function importedReleaseDownload(path:string):Promise<Response|null>{
 if(path.length>256)return null;
 const file=await db().one<{size:number;chunks:string}>(sql`SELECT size,chunks FROM (SELECT 0 AS source,f.release_id,f.size,f.chunks FROM agent_release_files f WHERE f.path=${path}
  UNION ALL SELECT 1 AS source,p.release_id,p.size,p.chunks FROM plugin_release_files p JOIN plugin_releases r ON r.id=p.release_id WHERE p.path=${path} AND r.state IN ('active','disabled')) served ORDER BY source,release_id LIMIT 1`);
 if(!file)return null;
 return streamReleaseFile(bindings().BUCKET,{size:Number(file.size),chunks:file.chunks});
}

/** One file of one release, streamed from its stored chunks, or null without its file row. */
export async function storedReleaseFile(releaseId:string,path:string):Promise<Response|null>{
 const file=await db().one<{size:number;chunks:string}>(sql`SELECT size,chunks FROM agent_release_files WHERE release_id=${releaseId} AND path=${path}`);
 if(!file)return null;
 return streamReleaseFile(bindings().BUCKET,{size:Number(file.size),chunks:file.chunks});
}

