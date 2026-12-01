'use client';
import {useState,type ReactNode} from 'react';
import {AlertTriangle,CloudDownload,Download,Info,PackageCheck,Trash2,type LucideIcon} from 'lucide-react';
import type {ReleaseDeletedRow,ReleaseFailureRow,ReleaseImportRow,ReleaseSourceState,ReleaseSourceView} from '@/lib/server/agent/release-source';
import {serverMessageText} from '@/lib/server-messages';
import type {MessageKey} from '@/lib/i18n/translate';
import {Btn,Card,Disclosure,Facts,IconTile,Menu,Notice,StatusPill,exactTime,relativeTime,type IconTone,type StatusKind} from '@/ui/kit/kit';
import {DataTable,pageWindow,type DataColumn} from '@/ui/kit/data-table';
import {Switch} from '@/ui/kit/field';
import {isDevVersion} from '@/lib/agent-update-state';
import {useLocale,useT,type Translate} from '@/ui/base/locale';
import {EMPTY_VALUE} from '@/lib/i18n/format';
import {deleteMenuEntry,type ReleaseDeletion} from '@/ui/settings/use-release-delete';

// The release source card of Settings → Agent releases (Owners only, docs/self-hosting.md,
// "Agent releases from GitHub"): the state of the last check and, after a failure, its
// danger notice lead the card (the focal point); then Last check and Source as facts, the
// switch "Import dev builds" and the no-rollout note. Below come three separate lists: the
// failed imports with their reasons (only when there are any), every imported release of both
// kinds with its row menu, and, closed, the deleted releases with "Import again" (only when
// there are any). The last two show 30 rows per page. A stored release that its catalog refuses
// (for example after a change of the publisher key) has a warning tile and the pill "Not
// usable"; one notice above the table gives their number on all pages and the next step. The portal reads the public repository without sign-in; the switch applies
// at once (optimistic, rolled back on a failure). The page (ui/settings/agent-releases-page.tsx)
// loads the view with the catalog, polls every 5 s while a check is queued or running, sends
// every request and has the page primary "Check now". Importing never updates a device.
export const releaseSourceRepository='github.com/nodiverna/nodiverna';
/** The rows per page of the imported and of the deleted releases. */
export const releasePageSize=30;
const stateKey:Record<ReleaseSourceState,MessageKey>={idle:'releaseSource.state.idle',queued:'releaseSource.state.queued',running:'releaseSource.state.running',failed:'releaseSource.state.failed'};
const stateKind:Record<ReleaseSourceState,StatusKind>={idle:'success',queued:'waiting',running:'waiting',failed:'critical'};
/** Whether a check of the source is queued or running: Check now waits, the page polls every 5 s. */
export const releaseSourceWorking=(source:Pick<ReleaseSourceView,'state'>|null|undefined)=>source?.state==='queued'||source?.state==='running';

type NamedRow=Pick<ReleaseImportRow,'kind'|'tag'|'version'>;
/** The visible name of a release in the card: an extension release shows its tag, an agent release its version. */
export const releaseLabel=(row:NamedRow)=>row.kind==='plugin'?row.tag:row.version;

/** Why "Import again" cannot run: a running check, a dev build while the switch is off, or another request. */
export function reimportBlockedReason(row:Pick<ReleaseDeletedRow,'version'>,source:Pick<ReleaseSourceView,'state'|'devBuilds'>,busy:boolean,t:Translate):string|undefined{
 if(source.state==='running')return t('releaseSource.blocked.running');
 if(isDevVersion(row.version)&&!source.devBuilds)return t('releaseSource.reimportDevBlocked');
 return busy?t('kit.busy'):undefined;
}

/** The neutral "Dev build" tag after the version of a dev build (X.Y.Z-dev.<sha7>); never the accent "Latest". */
export function DevBuildTag(){
 const t=useT();
 return <span className="sdx-tag">{t('releases.devBuild')}</span>;
}

export function ReleaseSource({source,now,onDevBuilds,devBuildsBusy=false,busy=false,importing=null,onDelete,onReimport}:{
 source:ReleaseSourceView;
 /** The time of the last load, for the relative last-check time. */now:number;
 /** Turns Import dev builds on or off; resolves true when the server took it, false to roll back. */
 onDevBuilds?:(enabled:boolean)=>Promise<boolean>;
 /** A change of the switch is out. */
 devBuildsBusy?:boolean;
 /** A request of the page is out or waits for MFA: Delete and the other "Import again" buttons wait. */
 busy?:boolean;
 /** The tag whose "Import again" request is out. */
 importing?:string|null;
 /** Asks before a release is deleted. */
 onDelete:(deletion:ReleaseDeletion)=>void;
 /** Asks for a new import of a deleted release. */
 onReimport:(row:ReleaseDeletedRow)=>void;
}){
 const t=useT(),[locale]=useLocale(),[deletedOpen,setDeletedOpen]=useState(false),[importsPage,setImportsPage]=useState(1),[deletedPage,setDeletedPage]=useState(1);
 // Clamped on every render, so a delete or an import never leaves an empty page.
 const shownImports=pageWindow(importsPage,releasePageSize,source.imports.length),shownDeleted=pageWindow(deletedPage,releasePageSize,source.deleted.length);
 // Only with a second page: the table shows its foot bar whenever it gets a pagination.
 const paging=(shown:{page:number;pages:number},total:number,onPage:(page:number)=>void)=>shown.pages>1?{page:shown.page,pageSize:releasePageSize,total,onPage}:undefined;
 const unverified=source.imports.filter(row=>!row.verified).length;
 const lastCheck=source.lastFinishedAt??source.lastStartedAt;
 const name=(row:NamedRow,icon?:LucideIcon,tone?:IconTone,state?:ReactNode)=><span className="sdx-release-name">{icon&&<IconTile icon={icon} tone={tone} size="sm"/>}<span className="sdx-release-version"><span className="mono">{releaseLabel(row)}</span>{row.kind==='plugin'&&<span className="sdx-tag">{t('releaseSource.extensionTag')}</span>}{isDevVersion(row.version)&&<DevBuildTag/>}{state}</span></span>;
 const time=(at:number)=><span className="mono sdx-muted-cell" title={exactTime(at,locale)}>{relativeTime(at,now,locale)}</span>;
 const failures:DataColumn<ReleaseFailureRow>[]=[
  {id:'version',label:t('releaseSource.col.version'),primary:true,cell:row=>name(row,AlertTriangle,'danger')},
  {id:'details',label:t('releaseSource.col.details'),wrap:true,cell:row=>row.reason?serverMessageText(row.reason,t):EMPTY_VALUE},
  {id:'checked',label:t('releaseSource.col.checked'),width:112,cell:row=>time(row.attemptedAt)},
 ];
 const imports:DataColumn<ReleaseImportRow>[]=[
  {id:'version',label:t('releaseSource.col.version'),primary:true,cell:row=>row.verified?name(row,PackageCheck,'success'):name(row,AlertTriangle,'warning',<StatusPill kind="warning" size="sm">{t('releaseSource.unverified')}</StatusPill>)},
  {id:'source',label:t('releaseSource.source'),cell:row=>row.source===null?EMPTY_VALUE:t(row.source==='folder'?'releaseSource.origin.folder':'releaseSource.origin.github')},
  {id:'imported',label:t('extensions.releases.col.imported'),cell:row=>time(row.importedAt)},
  {id:'actions',label:t('fleet.col.actions'),hideLabel:true,className:'sdx-col-actions',align:'end',cell:row=>{
   const label=releaseLabel(row);
   return <Menu label={t('releases.actionsFor',{version:label})} entries={[deleteMenuEntry({kind:row.kind,deleteBlocked:row.deleteBlocked,busy,t,onDelete:()=>onDelete({kind:row.kind,releaseId:row.releaseId,label})})]}/>;
  }},
 ];
 const deleted:DataColumn<ReleaseDeletedRow>[]=[
  {id:'version',label:t('releaseSource.col.version'),primary:true,cell:row=>name(row)},
  {id:'deleted',label:t('releaseSource.deletedAt'),cell:row=>time(row.deletedAt)},
  {id:'actions',label:t('fleet.col.actions'),hideLabel:true,className:'sdx-col-actions',cardFoot:true,align:'end',cell:row=>row.reimportRequested
   ?<StatusPill kind="waiting">{t('releaseSource.reimportRequested')}</StatusPill>
   :<Btn size="sm" icon={Download} aria-label={t('releaseSource.reimportLabel',{version:releaseLabel(row)})} loading={importing===row.tag} blocked={reimportBlockedReason(row,source,busy,t)} onClick={()=>onReimport(row)}>{t('releaseSource.reimport')}</Btn>},
 ];
 return (
  <div data-focus-section="">
   <Card title={t('releaseSource.title')} icon={CloudDownload} iconTone={source.state==='failed'?'danger':'accent'} meta={t('releaseSource.lead')} className="sdx-release-source" id="sdx-release-source" focusTarget flush>
    <div className="sdx-release-source-body">
     <div className="sdx-release-source-state" data-state={source.state} aria-live="polite"><StatusPill kind={stateKind[source.state]} size="lg">{t(stateKey[source.state])}</StatusPill></div>
     {source.state==='failed'&&source.lastError&&<Notice tone="danger" icon={AlertTriangle}>{serverMessageText(source.lastError,t)}</Notice>}
     <Facts columns={2} items={[
      {id:'lastCheck',label:t('releaseSource.lastCheck'),value:lastCheck===null?t('releaseSource.never'):<time dateTime={new Date(lastCheck).toISOString()}>{relativeTime(lastCheck,now,locale)}</time>,hint:lastCheck===null?undefined:exactTime(lastCheck,locale)},
      {id:'source',label:t('releaseSource.source'),value:releaseSourceRepository,mono:true},
     ]}/>
     {onDevBuilds&&<Switch label={t('releaseSource.devBuilds.label')} hint={t('releaseSource.devBuilds.hint')} checked={source.devBuilds} busy={devBuildsBusy} onChange={onDevBuilds}/>}
     <p className="sdx-release-source-note"><Info size={14} aria-hidden/>{t('releaseSource.noRollout')}</p>
    </div>
    {source.failures.length>0&&<div className="sdx-release-source-list" data-focus-section="">
     <h3 className="sdx-release-source-heading" tabIndex={-1}>{t('releaseSource.failures')}</h3>
     <DataTable<ReleaseFailureRow> columns={failures} rows={source.failures} rowKey={row=>row.tag} label={t('releaseSource.failuresCaption')} variant="flush" cards entranceId="release-source-failures"
      empty={{icon:PackageCheck,title:t('releaseSource.failures')}}/>
    </div>}
    <div className="sdx-release-source-list" data-focus-section="">
     <h3 className="sdx-release-source-heading" tabIndex={-1}>{t('releaseSource.imports')}</h3>
     {unverified>0&&<div className="sdx-release-source-warning"><Notice tone="warning" icon={AlertTriangle}>{t('releaseSource.unverifiedNotice',{count:unverified})}</Notice></div>}
     <DataTable<ReleaseImportRow> columns={imports} rows={source.imports.slice(shownImports.from,shownImports.to)} rowKey={row=>`${row.kind}:${row.releaseId}`} label={t('releaseSource.importsCaption')} variant="flush" cards entranceId="release-source-imports"
      pagination={paging(shownImports,source.imports.length,setImportsPage)}
      empty={{icon:CloudDownload,title:t('releaseSource.emptyTitle'),children:t('releaseSource.emptyBody')}}/>
    </div>
    {source.deleted.length>0&&<div className="sdx-release-source-deleted" data-focus-section="">
     <Disclosure icon={Trash2} title={t('releaseSource.deleted')} hint={t('releaseSource.deletedHint')} open={deletedOpen} onOpenChange={setDeletedOpen}>
      <DataTable<ReleaseDeletedRow> columns={deleted} rows={source.deleted.slice(shownDeleted.from,shownDeleted.to)} rowKey={row=>row.tag} label={t('releaseSource.deleted')} variant="flush" cards entranceId="release-source-deleted"
       pagination={paging(shownDeleted,source.deleted.length,setDeletedPage)}
       empty={{icon:Trash2,title:t('releaseSource.deleted')}}/>
     </Disclosure>
    </div>}
   </Card>
  </div>
 );
}
