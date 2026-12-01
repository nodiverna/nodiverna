'use client';
// Settings → Portal update (Owners only, docs/self-hosting.md "Portal updates"): which version runs, whether a newer
// stable version exists, its release notes and the commands for this kind of installation. It installs nothing.
// The focal point is the state pill with the versions below it: it answers "Do I have to update?". After it come the
// reason of a failed check, the facts, then the cards of the state. "Check now" is the page primary (PageFrame.header)
// and starts the same check as on Agent releases. The page asks again every 5 s while a check waits or runs, and on
// every console refresh; a finished check shows a toast. A failed refresh keeps the last data.
import {useCallback,useEffect,useRef,useState,type ReactNode} from 'react';
import {toast} from 'sonner';
import {AlertTriangle,ArrowUpCircle,CheckCircle2,CloudDownload,ExternalLink,FlaskConical,History,Info,Package,RefreshCw,ScrollText,SearchX,Terminal} from 'lucide-react';
import type {PortalUpdateView} from '@/lib/server/portal-update';
import type {MessageKey} from '@/lib/i18n/translate';
import {EMPTY_VALUE,formatDate} from '@/lib/i18n/format';
import {serverMessageText} from '@/lib/server-messages';
import {api,message} from '@/ui/base/api';
import {useClockNow} from '@/ui/base/clock-store';
import {useLocale,useT} from '@/ui/base/locale';
import {Btn,Card,CommandBlock,Disclosure,Empty,EntranceList,Facts,IconTile,Notice,RichText,Segmented,SettingsPage,StatusPill,Steps,exactTime,relativeTime,type IconTone,type IconType,type StatusKind} from '@/ui/kit/kit';
import {composeKinds,latestPortalVersion,portalCheckWorking,readComposeKind,saveComposeKind,updateGuideUrl,updateSteps,type ComposeKind} from '@/ui/settings/portal-update-model';
import {ReleaseNotes} from '@/ui/settings/release-notes';
import {frameHeader,useFrameRefresh,type PageFrame} from '@/ui/shell/page-frame';
import '@/ui/settings/portal-update.css';

export const portalUpdatePollMs=5000;
type Release=PortalUpdateView['releases'][number];

const states:Readonly<Record<PortalUpdateView['state'],{label:MessageKey;kind:StatusKind;icon:IconType;tone:IconTone}>>={
 available:{label:'portalUpdate.state.available',kind:'accent',icon:ArrowUpCircle,tone:'accent'},
 current:{label:'portalUpdate.state.current',kind:'success',icon:CheckCircle2,tone:'success'},
 development:{label:'portalUpdate.state.development',kind:'neutral',icon:FlaskConical,tone:'neutral'},
 unknown:{label:'portalUpdate.state.unknown',kind:'neutral',icon:SearchX,tone:'neutral'},
};
const stepLabels={patch:'portalUpdate.step.patch',minor:'portalUpdate.step.minor',major:'portalUpdate.step.major'} as const satisfies Record<NonNullable<Release['step']>,MessageKey>;

/** A version; it never breaks over two lines. */
function Version({value}:{value:string}){return <span className="mono sdx-portal-version">{value}</span>;}
/** A link styled like Btn size="sm", which only renders buttons. It opens a new tab. */
function OutLink({href,children}:{href:string;children:ReactNode}){return <a className="sdx-btn sdx-btn-secondary sdx-btn-sm" href={href} target="_blank" rel="noreferrer"><ExternalLink size={14} aria-hidden/><span>{children}</span></a>;}

/** The name of a release with its step. */
function ReleaseTitle({release}:{release:Release}){
 const t=useT();
 return <span className="sdx-portal-title"><span>{t('portalUpdate.releaseTitle',{version:release.version})}</span>{release.step&&<span className="sdx-tag sdx-tag-sm">{t(stepLabels[release.step])}</span>}</span>;
}
/** "Released <date>", or nothing without a date. */
function useReleased(){
 const t=useT(),[locale]=useLocale();
 return (release:Pick<Release,'publishedAt'>)=>release.publishedAt===null?undefined:t('portalUpdate.released',{date:formatDate(locale,release.publishedAt)});
}
/** The notes of a release, or why there are none. */
export function Notes({release}:{release:Pick<Release,'notes'|'notesTruncated'>}){
 const t=useT();
 return <>
  {release.notes.trim()?<ReleaseNotes notes={release.notes}/>:<p className="sdx-portal-note">{t('portalUpdate.notesEmpty')}</p>}
  {release.notesTruncated&&<p className="sdx-portal-note">{t('portalUpdate.notesTruncated')}</p>}
 </>;
}

/** The state card: the state pill with the versions, the reason of a failed check and the facts. */
export function PortalState({view,now}:{view:PortalUpdateView;now:number}){
 const t=useT(),[locale]=useLocale(),look=states[view.state],latest=latestPortalVersion(view),{checkedAt}=view.check;
 return <Card className="sdx-portal-state">
  <div className="sdx-portal-state-body">
   <div className="sdx-portal-answer" aria-live="polite">
    <IconTile icon={look.icon} tone={look.tone}/>
    <div>
     <StatusPill kind={look.kind} size="lg">{t(look.label)}</StatusPill>
     <p className="mono sdx-portal-versions"><span>{view.current.version}</span>{view.state==='available'&&latest&&<><span aria-hidden="true"> → </span><span>{latest}</span></>}</p>
    </div>
   </div>
   {view.check.state==='failed'&&view.check.lastError&&<Notice tone="danger" icon={AlertTriangle}>{serverMessageText(view.check.lastError,t)}</Notice>}
   <Facts columns={3} stacked items={[
    {id:'installed',label:t('portalUpdate.installed'),value:<Version value={view.current.version}/>},
    {id:'latest',label:t('portalUpdate.latest'),value:latest?<Version value={latest}/>:EMPTY_VALUE},
    {id:'lastCheck',label:t('portalUpdate.lastCheck'),value:checkedAt===null?t('releaseSource.never'):<time dateTime={new Date(checkedAt).toISOString()} title={exactTime(checkedAt,locale)}>{relativeTime(checkedAt,now,locale)}</time>},
   ]}/>
   <p className="sdx-portal-note">{t('portalUpdate.lead')}</p>
  </div>
 </Card>;
}

/** The card of the highest version: its date, its notes and its page on GitHub. */
export function ReleaseCard({release,tone}:{release:Release;tone:IconTone}){
 const t=useT(),released=useReleased();
 return <Card title={<ReleaseTitle release={release}/>} icon={Package} iconTone={tone} meta={released(release)} actions={<OutLink href={release.url}>{t('portalUpdate.viewOnGithub')}</OutLink>}>
  <section className="sdx-portal-notes"><h3>{t('portalUpdate.notes')}</h3><Notes release={release}/></section>
 </Card>;
}

/** The closed list of the versions between the running and the highest one, each with its notes. */
export function VersionsBetween({view}:{view:PortalUpdateView}){
 const t=useT(),released=useReleased(),[latest,...between]=view.releases;
 return <Disclosure icon={History} title={t('portalUpdate.between',{current:view.current.version,version:latest.version})}>
  {between.map(release=><section key={release.version} className="sdx-portal-notes sdx-portal-between">
   <h3><ReleaseTitle release={release}/></h3>
   {release.publishedAt!==null&&<p className="sdx-portal-note">{released(release)}</p>}
   <Notes release={release}/>
   <div><OutLink href={release.url}>{t('portalUpdate.viewOnGithub')}</OutLink></div>
  </section>)}
 </Disclosure>;
}

/** How to update to `version`: the steps of this kind of installation. With an unknown kind, the Owner chooses one. */
export function UpdateStepsCard({install,version}:{install:PortalUpdateView['install'];version:string}){
 const t=useT(),[chosen,setChosen]=useState<ComposeKind>(()=>readComposeKind());
 const kind=install==='unknown'?chosen:install,steps=updateSteps(kind,version);
 const choose=(next:ComposeKind)=>{setChosen(next);saveComposeKind(next);};
 return <Card title={t('portalUpdate.steps.title')} icon={Terminal} iconTone="neutral" description={t(kind==='azure'?'portalUpdate.steps.azure':'portalUpdate.steps.lead')}>
  <div className="sdx-portal-steps">
   {install==='unknown'&&<div><Segmented<ComposeKind> label={t('portalUpdate.steps.kind')} value={chosen} onChange={choose} items={composeKinds.map(item=>({id:item.id,label:t(item.label)}))}/></div>}
   {kind!=='azure'&&<p>{t('portalUpdate.steps.folder')}</p>}
   {kind!=='azure'&&<p className="sdx-portal-pinned"><Info size={14} aria-hidden/><span><RichText text={t('portalUpdate.steps.pinned')} parts={{version:<Version value={version}/>}}/></span></p>}
   <Steps label={t('portalUpdate.steps.title')} items={steps.map(step=>({id:step.id,title:t(step.title),children:<>
    <CommandBlock command={step.command}/>{step.note&&<p className="sdx-portal-note">{t(step.note)}</p>}
   </>}))}/>
   <div><OutLink href={updateGuideUrl(kind)}>{t('portalUpdate.steps.guide')}</OutLink></div>
  </div>
 </Card>;
}

export default function PortalUpdatePage({frame,now:pinnedNow}:{frame?:PageFrame;
 /** Pins the time (tests). */
 now?:number}){
 const t=useT(),[locale]=useLocale(),now=useClockNow(pinnedNow);
 const [data,setData]=useState<{view:PortalUpdateView;loadedAt:number}|null>(null),[error,setError]=useState(''),[loading,setLoading]=useState(false),[checking,setChecking]=useState(false);
 const alive=useRef(true),generation=useRef(0),controller=useRef<AbortController|null>(null),wasWorking=useRef(false);
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;controller.current?.abort();};},[]);
 const show=useCallback((view:PortalUpdateView)=>{
  const nowWorking=portalCheckWorking(view),finished=wasWorking.current&&!nowWorking;
  wasWorking.current=nowWorking;
  setData({view,loadedAt:Date.now()});setError('');
  if(!finished)return;
  if(view.check.state==='failed'&&view.check.lastError)toast.error(serverMessageText(view.check.lastError,t));else toast.success(t('portalUpdate.checkDone'));
 },[t]);
 const load=useCallback(async()=>{
  controller.current?.abort();const request=new AbortController();controller.current=request;const revision=++generation.current;
  const isCurrent=()=>alive.current&&!request.signal.aborted&&revision===generation.current;
  setLoading(true);
  try{const view=await api<PortalUpdateView>('/api/portal-update',undefined,request.signal);if(isCurrent())show(view);}
  catch(failure){if(isCurrent())setError(message(failure,locale));}
  finally{if(alive.current&&revision===generation.current)setLoading(false);}
 },[locale,show]);
 useEffect(()=>{queueMicrotask(()=>void load());},[load]);
 useFrameRefresh(frame,load);
 const view=data?.view??null,working=portalCheckWorking(view);
 useEffect(()=>{
  if(!working)return;
  const timer=setInterval(()=>void load(),portalUpdatePollMs);
  return()=>clearInterval(timer);
 },[load,working]);
 const checkNow=async()=>{
  if(checking||working)return;
  setChecking(true);
  try{
   const next=await api<PortalUpdateView>('/api/portal-update',{action:'check'});
   if(!alive.current)return;
   // A load that is still out has an older answer.
   controller.current?.abort();generation.current++;setLoading(false);
   show(next);
  }catch(failure){if(alive.current)toast.error(message(failure,locale));}
  finally{if(alive.current)setChecking(false);}
 };
 const checkButton=(variant:'primary'|'secondary')=><Btn variant={variant} icon={RefreshCw} loading={checking} blocked={working?t('releaseSource.blocked.running'):undefined} onClick={()=>void checkNow()}>{t('releaseSource.checkNow')}</Btn>;
 const latest=view?.releases[0],available=view?.state==='available';
 return <>
  {frameHeader(frame,checkButton('primary'))}
  <SettingsPage label={t('nav.settings.portalUpdate')} loading={!view&&!error} loadError={error?view?`${error} ${t('notifications.staleData')}`:error:undefined} onRetry={()=>void load()} retrying={loading}>
   {view&&<EntranceList id="portal-update" className="sdx-portal-update">
    <div key="state"><PortalState view={view} now={data?.loadedAt||now}/></div>
    {view.state==='development'&&<div key="development"><Notice tone="info" icon={Info}><RichText text={t('portalUpdate.development')} parts={{version:<Version value={view.current.version}/>}}/></Notice></div>}
    {view.state==='unknown'&&<div key="unknown"><Card flush><Empty icon={CloudDownload} title={t('portalUpdate.emptyTitle')} action={checkButton('secondary')}>{t('portalUpdate.emptyBody')}</Empty></Card></div>}
    {latest&&<div key="release"><ReleaseCard release={latest} tone={available?'accent':'neutral'}/></div>}
    {available&&view.releases.length>1&&<div key="between"><VersionsBetween view={view}/></div>}
    {available&&latest&&<div key="steps"><UpdateStepsCard install={view.install} version={latest.version}/></div>}
    {view.state==='current'&&view.installed&&<div key="installed"><Disclosure icon={ScrollText} title={t('portalUpdate.installedNotes')}>
     <section className="sdx-portal-notes sdx-portal-between"><Notes release={view.installed}/><div><OutLink href={view.installed.url}>{t('portalUpdate.viewOnGithub')}</OutLink></div></section>
    </Disclosure></div>}
   </EntranceList>}
  </SettingsPage>
 </>;
}
