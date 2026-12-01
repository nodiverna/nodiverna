import {pluginAuditActions,routeAuditActions} from '../../audit-actions';
import type {ApiErrorKey} from '../../errors/api-error-keys';
import type {Viewer} from '../../types';
import {auditAfterChange,auditEvent} from '../audit';
import {HttpError,now} from '../context';
import {db,jsonText,runSteps,sql,type Queryable,type Sql,type Tx} from '../db';
import {latestPluginReleases} from '../extensions/plugin-releases';
import {mfaSessionFence,requireLiveSessions} from '../identity/mfa';
import {can,viewerCanSql} from '../identity/policy/can';
import {clearBootstrapRelease,releases,type ReleaseSummary} from './releases';

// Deleting an imported agent or plugin release (docs/self-hosting.md, "Delete a
// release") for app/api/releases and app/api/plugins. Owners only, routine
// (lib/step-up.ts): a confirmation and the live MFA login session, no step-up.
// One SERIALIZABLE transaction checks the live Owner right, the MFA session, the
// latest rule and the open jobs, then removes the release with its file, state
// and import rows and writes the deletion record and one audit row. A job INSERT
// requires the release row (release-rollout.ts, extensions/plugins.ts), so of a
// delete and a deploy at the same time exactly one wins. The stored chunks stay:
// the cleanup of the next check removes the unused ones
// (runtime/release-import.mjs). Checks skip the tag until an Owner asks to
// import it again (release-source.ts) or imports it from a folder.

export type ReleaseKind='agent'|'plugin';
/** The GitHub tags of the releases; a deletion record and an import row have the tag as their key. */
export const agentReleaseTag=(version:string)=>`agent-v${version}`;
export const pluginReleaseTag=(name:string,version:string)=>`plugin-${name}-v${version}`;
/** Why an Owner cannot delete a release: it is the latest one, or an open job installs it. */
export type DeleteBlocked='latest'|'inUse'|null;

/** The job action that installs a release of each kind, and the errors of its two rules. */
const rules:Record<ReleaseKind,{job:string;latest:ApiErrorKey;inUse:ApiErrorKey}>={
 agent:{job:'agent-update',latest:'apiError.release.latestStays',inUse:'apiError.release.inUse'},
 plugin:{job:'plugin-install',latest:'apiError.plugin.latestStays',inUse:'apiError.plugin.releaseInUse'},
};
/** A pending job counts also before its not_before time. */
const openJob=sql`state IN ('pending','running')`;
const jobRelease=()=>jsonText(sql`parameters`,'releaseId');

/** The ids that the latest rule keeps: the latest agent release, or the newest active release of each plugin name. */
async function latestIds(kind:ReleaseKind,database:Queryable,catalog?:readonly ReleaseSummary[]):Promise<Set<string>>{
 if(kind==='plugin')return new Set((await latestPluginReleases(database)).map(release=>release.id));
 return new Set((catalog??await releases(database)).filter(release=>release.latest).map(release=>release.id));
}

/** Why each release of both kinds cannot be deleted now, for the pages; a delete checks again. */
export async function deleteBlocks(catalog?:readonly ReleaseSummary[]):Promise<(kind:ReleaseKind,id:string)=>DeleteBlocked>{
 const [agent,plugin,jobs]=await Promise.all([
  latestIds('agent',db(),catalog),latestIds('plugin',db()),
  db().query<{action:string;id:string|null}>(sql`SELECT DISTINCT action,${jobRelease()} AS id FROM jobs WHERE action IN (${rules.agent.job},${rules.plugin.job}) AND ${openJob}`),
 ]);
 const latest={agent,plugin};
 return (kind,id)=>latest[kind].has(id)?'latest':jobs.some(job=>job.action===rules[kind].job&&job.id===id)?'inUse':null;
}

type StoredRelease={tag:string;version:string;label:string};
/** The stored row, whether or not the catalog lists it or its signature verifies. */
async function storedRelease(tx:Tx,kind:ReleaseKind,id:string):Promise<StoredRelease|null>{
 if(kind==='agent'){
  const row=await tx.one<{version:string}>(sql`SELECT version FROM agent_releases WHERE id=${id}`);
  return row&&{tag:agentReleaseTag(row.version),version:row.version,label:row.version};
 }
 const row=await tx.one<{name:string;version:string}>(sql`SELECT name,version FROM plugin_releases WHERE id=${id}`);
 return row&&{tag:pluginReleaseTag(row.name,row.version),version:row.version,label:`${row.name} ${row.version}`};
}
/** Removes the release with its file and state rows, the rows that reference it first. */
const removeRelease:Record<ReleaseKind,(id:string)=>Sql[]>={
 agent:id=>[sql`DELETE FROM agent_release_files WHERE release_id=${id}`,sql`DELETE FROM agent_release_states WHERE release_id=${id}`,sql`DELETE FROM agent_releases WHERE id=${id}`],
 plugin:id=>[sql`DELETE FROM plugin_release_files WHERE release_id=${id}`,sql`DELETE FROM plugin_releases WHERE id=${id}`],
};

/** Deletes one release for the Owner `v`. An unknown id, or one of the other kind, answers 404. */
export async function deleteRelease(request:Request,v:Viewer,kind:ReleaseKind,id:string):Promise<void>{
 const owner=viewerCanSql(v,'instance.owner'),fence=await mfaSessionFence(request,v),rule=rules[kind],time=now();
 const refused=await db().transaction(async(tx):Promise<'denied'|ApiErrorKey|null>=>{
  if(!await tx.one(sql`SELECT 1 AS admitted WHERE (${owner}) AND (${fence})`))return 'denied';
  const release=await storedRelease(tx,kind,id);
  if(!release)return 'apiError.release.notFound';
  if((await latestIds(kind,tx)).has(id))return rule.latest;
  if(await tx.one(sql`SELECT id FROM jobs WHERE action=${rule.job} AND ${openJob} AND ${jobRelease()}=${id} LIMIT 1`))return rule.inUse;
  await runSteps(tx,[
   ...removeRelease[kind](id),
   sql`DELETE FROM agent_release_imports WHERE (release_id=${id} AND kind=${kind}) OR tag=${release.tag}`,
   sql`INSERT INTO release_deletions (tag,kind,version,deleted_at,deleted_by) VALUES (${release.tag},${kind},${release.version},${time},${v.id})
    ON CONFLICT (tag) DO UPDATE SET kind=excluded.kind,version=excluded.version,deleted_at=excluded.deleted_at,deleted_by=excluded.deleted_by,reimport_requested_at=NULL`,
   ...auditEvent({actor:v.label,action:kind==='agent'?routeAuditActions.releaseDeleted:pluginAuditActions.releaseDeleted,target:release.label,guard:auditAfterChange,at:time}),
  ]);
  return null;
 });
 if(refused==='denied')throw await deniedError(request,v);
 if(refused)throw new HttpError(refused);
 // Only after the commit: this process may still hold the deleted release as the bootstrap answer.
 if(kind==='agent')clearBootstrapRelease();
}

/** The error after a guard of the MFA session and the Owner right refused a write: an ended session answers its own error, anything else `permission`. */
export async function deniedError(request:Request,v:Viewer,permission:ApiErrorKey='apiError.policy.permissionMissing'):Promise<HttpError>{
 await requireLiveSessions(request,v);
 return new HttpError(permission);
}

/**
 * The error of a deactivation that wrote nothing because something changed
 * meanwhile: the release is gone, the MFA session or the Owner right ended, or
 * any other change.
 */
export async function disableChangedError(request:Request,v:Viewer,id:string):Promise<HttpError>{
 if(!await db().one(sql`SELECT id FROM agent_releases WHERE id=${id}`))return new HttpError('apiError.release.notFound');
 await requireLiveSessions(request,v);
 if(!await can(v,'instance.owner',{fresh:true}))return new HttpError('apiError.policy.permissionMissing');
 return new HttpError('apiError.release.rolloutChanged');
}
