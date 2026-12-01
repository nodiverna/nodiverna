// Settings → Agent releases on the kit: the real page ui/settings/agent-releases-page.tsx with the real release source
// card (ui/settings/release-source.tsx), the real useStepUp and useFrameRefresh, on deterministic hooks; kit parts stay
// named nodes. Covered: one SettingsPage with its loading and error look, the page primary "Check now" in the
// frame header with its blocked reason and polling, the refresh of the console, the release source card (state
// pill and failure notice first, Last check and Source as Facts, the imports DataTable with the reason text of a
// failed row, and no token form, confirmation or step-up dialog in the card since the repository is public), the agent releases DataTable (columns, sorting, Latest tag, sizes), the row
// menu with its blocked entries and both confirmations sent through useStepUp, the details Drawer, the empty
// state, the switch "Import dev builds" (only with the Owner's source, optimistic through useStepUp, rolled back on a
// failure) and the neutral "Dev build" tag of dev builds (table, drawer, imports; never "Latest"), and source guards
// (no window.confirm, DetailDrawer, shadcn, ErrorNote, KPI style or English literals). The three lists of the card
// (failed imports, imported and deleted releases) with their order, columns, paging and empty state, the releases the
// catalog refuses (tile, pill and one notice), the shared delete flow for both kinds (blocked reasons, endpoint, one
// request, MFA, errors), "Import again" in every state, and the focus that stays in its section. The minimum portal
// version: the column, every status in the table and the details, the hints, and the one warning above the table
// (singular and plural, the highest minimum, dev builds with the switch on and off).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import {de,i18nRequire,formatModule,translateModule} from '../../support/i18n-stubs.mjs';
const {translate}=translateModule;

let checks=0;
const check=(actual,expected,label)=>{assert.deepEqual(actual,expected,label);checks++;};
const ok=(value,label)=>{assert.ok(value,label);checks++;};
const compile=file=>ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
class ApiError extends Error{constructor(message,status,code){super(message);this.status=status;this.code=code;}}
const stepUpRules=await import('../../../lib/step-up.ts'),codes=await import('../../../lib/errors/codes.ts'),tableSort=await import('../../../ui/base/table-sort.ts');
const releaseVersion=await import('../../../runtime/release-version.mjs'),portalVersions=await import('../../../runtime/portal-version.mjs');
const {releaseImportReasonText}=await import('../../../runtime/release-import.mjs');
const {pageWindow}=await import('../../../ui/kit/data-table-model.ts');

const releases=[
 {id:'latest',version:'4.9.0',sha256:'a'.repeat(64),size:5*1048576,createdAt:10,active:true,latest:true,minPortalVersion:'0.1.0',portalTooOld:false,changelog:null},
 {id:'older',version:'4.8.0',sha256:'b'.repeat(64),size:100,createdAt:5,active:true,latest:false,minPortalVersion:'0.1.0',portalTooOld:false,changelog:{features:['Neue Funktion'],fixes:[]}},
 {id:'disabled',version:'4.10.0-rc',sha256:'c'.repeat(64),size:2048,createdAt:1,active:false,latest:false,minPortalVersion:'0.1.0',portalTooOld:false,changelog:null},
];
const view=(overrides={})=>({repository:'nodiverna/nodiverna',state:'idle',lastStartedAt:1000,lastFinishedAt:2000,lastError:null,devBuilds:false,imports:[],failures:[],deleted:[],...overrides});
const failure=(tag,reason,extra={})=>({tag,kind:'agent',version:tag.split('-v').at(-1),source:'github',reason:`serverMessage.releaseImport.${reason}`,attemptedAt:1500,...extra});
const imported=(tag,extra={})=>({tag,kind:tag.startsWith('plugin-')?'plugin':'agent',version:tag.split('-v').at(-1),releaseId:'id-'+tag,source:'github',importedAt:1000,verified:true,deleteBlocked:null,...extra});
const removed=(tag,extra={})=>({tag,kind:tag.startsWith('plugin-')?'plugin':'agent',version:tag.split('-v').at(-1),deletedAt:1200,reimportRequested:false,...extra});

/** The page with fake hooks; get answers GET /api/releases, post the POSTs. */
function harness({get=async()=>({releases,source:view()}),post=async()=>({ok:true})}={}){
 const cells=[],effects=[],calls=[],intervals=new Map(),toasts=[];let cursor=0,dirty=false,tree;
 const changed=(old,deps)=>!old||!deps||deps.some((value,index)=>!Object.is(value,old.deps?.[index]));
 const hooks={
  useState(initial){const index=cursor++;cells[index]??={value:typeof initial==='function'?initial():initial};return [cells[index].value,next=>{const value=typeof next==='function'?next(cells[index].value):next;if(!Object.is(value,cells[index].value)){cells[index].value=value;dirty=true;}}];},
  useRef(initial){const index=cursor++;cells[index]??={value:{current:initial}};return cells[index].value;},
  useLayoutEffect(){cursor++;},
  useCallback(fn,deps){const index=cursor++,old=cells[index];if(changed(old,deps))cells[index]={deps,value:fn};return cells[index].value;},
  useEffect(fn,deps){const index=cursor++,old=cells[index];if(changed(old,deps))effects.push(()=>{old?.cleanup?.();cells[index]={deps,cleanup:fn()};});},
 };
 const jsx=(type,props)=>typeof type==='function'?type(props??{}):({type,props:props??{}});
 const toast={success:text=>toasts.push(['success',text]),error:text=>toasts.push(['error',text])};
 const api=async(url,payload)=>{calls.push({url,payload});return payload?post(payload):get();};
 const kit={Btn:'Btn',Card:'Card',CopyValue:'CopyValue',Disclosure:'Disclosure',Drawer:'Drawer',Facts:'Facts',IconTile:'IconTile',Menu:'Menu',Notice:'Notice',SettingsPage:'SettingsPage',
  RichText:({text,parts})=>({type:'RichText',props:{children:text.split(/\{(\w+)\}/).map((piece,index)=>index%2?parts[piece]??`{${piece}}`:piece)}}),StatusPill:'StatusPill',
  exactTime:value=>'exact:'+value,relativeTime:(value,now)=>'ago:'+(now-value)};
 const modules={};
 const load=(file,extra={})=>{
  if(modules[file])return modules[file];
  const mod={exports:{}};modules[file]=mod.exports;
  const require=id=>{
   const stub=extra[id]??i18nRequire(id);if(stub)return stub;
   if(id==='react')return hooks;if(id==='react/jsx-runtime')return {jsx,jsxs:jsx,Fragment:'Fragment'};
   if(id==='lucide-react')return new Proxy({}, {get:(_target,key)=>String(key)});if(id.endsWith('.css'))return {};
   const shared={'sonner':{toast},'@/ui/base/clock-store':{useClockNow:pinned=>pinned??Date.now(),consoleClock:{now:()=>Date.now()}},'@/ui/base/api':{api,ApiError,message:error=>error.message},'@/ui/session/mfa-step-up':{MfaStepUp:'MfaStepUp'},'@/ui/kit/kit':kit,
    '@/ui/kit/confirm-dialog':{ConfirmDialog:'ConfirmDialog'},'@/ui/kit/data-table':{DataTable:'DataTable',pageWindow,returnsFocusToTrigger:()=>true},'@/ui/kit/field':{Field:'Field',Switch:'Switch'},'@/lib/agent-update-state':{isDevVersion:releaseVersion.isDevVersion},'@/runtime/portal-version.mjs':portalVersions,
    '@/lib/step-up':stepUpRules,'@/lib/errors/codes':codes,'@/ui/base/table-sort':tableSort,'@/lib/i18n/format':formatModule,
    '@/ui/session/step-up-retry':()=>load('ui/session/step-up-retry.ts',{'@/ui/base/api':{message:error=>error.message}}),'@/ui/shell/page-frame':()=>load('ui/shell/page-frame.ts'),'@/ui/settings/release-source':()=>load('ui/settings/release-source.tsx'),
    '@/ui/settings/release-delete-dialog':()=>load('ui/settings/release-delete-dialog.tsx'),'@/ui/settings/use-release-delete':()=>load('ui/settings/use-release-delete.ts'),'@/ui/kit/use-kept-focus':()=>load('ui/kit/use-kept-focus.ts')};
   const found=shared[id];if(found)return typeof found==='function'?found():found;
   throw Error('Unexpected import '+id);
  };
  new Function('require','module','exports','setInterval','clearInterval',compile(path.resolve(file)))(require,mod,mod.exports,(fn,ms)=>{const id=Math.random();intervals.set(id,{fn,ms});return id;},id=>intervals.delete(id));
  modules[file]=mod.exports;return mod.exports;
 };
 const page=load('ui/settings/agent-releases-page.tsx');
 const headers=[];
 const props={servers:[],viewer:{id:'owner',permissions:['*']},demo:false,now:9000,onConfirm(){},frame:{header:primary=>{headers.push(primary);return {type:'PageHeader',props:{primary}};},refresh:0}};
 function nodes(node){if(arguments.length===0)node=tree;if(!node||typeof node!=='object')return [];if(Array.isArray(node))return node.flatMap(item=>nodes(item));return [node,...[node.props?.children,node.props?.actions,node.props?.wide,node.props?.primary].flat(Infinity).flatMap(child=>nodes(child))];}
 const text=node=>!node||typeof node!=='object'?(typeof node==='string'||typeof node==='number'?String(node):''):Array.isArray(node)?node.map(text).join(''):[node.props?.title,node.props?.children,(node.props?.items??[]).map(item=>[item.label,item.value,item.hint])].flat(Infinity).map(child=>typeof child==='string'||typeof child==='number'?child:text(child)).join(' ');
 function render(){let limit=0;do{cursor=0;dirty=false;headers.length=0;tree=page.default(props);for(const effect of effects.splice(0))effect();if(limit++>10)throw Error('Unstable render');}while(dirty);}
 async function settle(){for(let n=0;n<20;n++){await new Promise(resolve=>setImmediate(resolve));if(dirty||effects.length)render();}}
 const find=predicate=>nodes().find(predicate);
 render();
 return {props,calls,toasts,intervals,page,load,render,settle,find,nodes,text:node=>text(node??tree),
  posts:()=>calls.filter(call=>call.payload).map(call=>call.payload),gets:()=>calls.filter(call=>!call.payload).length,
  primary:()=>headers.at(-1),settings:()=>find(node=>node.type==='SettingsPage'),
  table:()=>find(node=>node.type==='DataTable'&&node.props.label===de('releases.title')),
  imports:()=>find(node=>node.type==='DataTable'&&node.props.label===de('releaseSource.importsCaption')),
  failures:()=>find(node=>node.type==='DataTable'&&node.props.label===de('releaseSource.failuresCaption')),deleted:()=>find(node=>node.type==='DataTable'&&node.props.label===de('releaseSource.deleted')),
  confirm:()=>find(node=>node.type==='ConfirmDialog'&&node.props.open),dialogs:()=>nodes().filter(node=>node.type==='MfaStepUp'),
  openDialog:()=>nodes().find(node=>node.type==='MfaStepUp'&&node.props.open),
  periods:()=>[...intervals.values()].map(entry=>entry.ms)};
}

// ---- The frame: one SettingsPage, loading, error, the page primary and the refresh ----
{
 let ui=harness();
 check([ui.settings().props.loading,ui.settings().props.label,ui.settings().props.className],[true,de('nav.settings.agentReleases'),'sdx-agent-releases-page'],'first load: SettingsPage loading with the page label');
 await ui.settle();
 check([ui.gets(),ui.settings().props.loading,ui.settings().props.loadError],[1,false,undefined],'one GET, then the content');
 const wide=ui.settings().props.wide;
 check(ui.nodes(wide).filter(node=>['Card','PluginReleases','ExtensionReleases'].includes(node.type)).map(node=>node.type==='Card'?node.props.title:node.type),[de('releases.title')],'only the agent releases are the wide content: the extension releases have their own page');
 ok(!ui.text(wide).includes(de('extensions.releases.title')),'no extension release card on Agent releases');
 ok(ui.nodes(ui.settings().props.children).some(node=>node.type==='Card'&&node.props.title===de('releaseSource.title')),'the release source card is in the column');
 const primary=ui.primary();
 check([primary.type,primary.props.variant,primary.props.icon,primary.props.children,primary.props.blocked,primary.props.loading],['Btn','primary','RefreshCw',de('releaseSource.checkNow'),undefined,false],'the page primary Check now (RefreshCw) in the frame header');
 ok(!ui.nodes(ui.settings()).some(node=>node.type==='Btn'&&[node.props.children].flat().join('')===de('releaseSource.checkNow')),'the release source card head has no Check now');
 check(ui.periods(),[60000],'idle: the page asks every minute');
 ui.props.frame={...ui.props.frame,refresh:1};ui.render();await ui.settle();
 check(ui.gets(),2,'a console refresh runs the GET again');
 check(ui.settings().props.loading,false,'the loaded data stays visible');

 let state='idle';
 ui=harness({get:async()=>({releases,source:view({state})}),post:async payload=>{if(payload.action==='check'){state='queued';return {source:view({state:'queued'})};}throw Error('unexpected');}});await ui.settle();
 ui.primary().props.onClick();ui.render();
 check(ui.primary().props.loading,true,'Check now is loading while its request runs');
 await ui.settle();
 check([ui.posts(),ui.toasts],[[{action:'check'}],[['success',de('releaseSource.checkQueued')]]],'Check now posts check and confirms with releaseSource.checkQueued');
 check([ui.primary().props.blocked,ui.periods()],[de('releaseSource.blocked.running'),[5000]],'blocked while queued; the page asks every 5 seconds');
 ui=harness({get:async()=>({releases,source:view({state:'running'})})});await ui.settle();
 check([ui.primary().props.blocked,ui.find(node=>node.type==='StatusPill').props.kind,ui.find(node=>node.type==='StatusPill').props.size],[de('releaseSource.blocked.running'),'waiting','lg'],'running: blocked, the waiting pill in the large focal size');

 let fail=false;
 ui=harness({get:async()=>{if(fail)throw new ApiError('offline',503);return {releases,source:view()};}});await ui.settle();
 fail=true;[...ui.intervals.values()][0].fn();await ui.settle();
 check(ui.settings().props.loadError,`${de('releases.loadFailed')} ${de('notifications.staleData')}`,'a failed reload keeps the data and ends with the stale-data note');
 ok(!!ui.table(),'the table stays');
 ui=harness({get:async()=>{throw new ApiError('offline',503);}});await ui.settle();
 check([ui.settings().props.loading,ui.settings().props.loadError,ui.table()],[false,de('releases.loadFailed'),undefined],'a first failure shows releases.loadFailed');
 ui.settings().props.onRetry();await ui.settle();
 check(ui.gets(),2,'Try again repeats the GET');
}

// ---- The release source card ----
{
 let ui=harness({get:async()=>({releases,source:view({failures:[failure('agent-v4.12.1','signatureInvalid')]})})});await ui.settle();
 const card=ui.find(node=>node.type==='Card'&&node.props.title===de('releaseSource.title'));
 const body=ui.nodes(card),order=body.filter(node=>['StatusPill','Notice','Facts','form','DataTable'].includes(node.type)).map(node=>node.type);
 check(order,['StatusPill','Facts','DataTable','DataTable'],'idle: the state pill leads, then the facts, the failed imports and the imported releases');
 check(body.filter(node=>['Field','form','ConfirmDialog','MfaStepUp','input'].includes(node.type)).map(node=>node.type),[],'no token Field, form, input, ConfirmDialog or MfaStepUp in the card');
 check(ui.nodes().filter(node=>node.type==='Btn'&&/token/i.test([node.props.children].flat().join(''))).length,0,'no Save token or Remove token button');
 check(ui.dialogs().length,4,'the page has one MfaStepUp each for delete, deactivate, import again and the dev builds switch');
 const facts=body.find(node=>node.type==='Facts');
 check(facts.props.items.map(item=>[item.id,item.mono??false]),[['lastCheck',false],['source',true]],'Last check and Source (mono) as Facts');
 const last=facts.props.items[0];
 check([last.value.type,/^ago:\d+$/.test(last.value.props.children),last.value.props.dateTime,last.hint],['time',true,new Date(2000).toISOString(),'exact:2000'],'Last check: the relative time (to the load), the exact time as hint');
 const imports=ui.imports(),failures=ui.failures();
  check([imports.props.cards,imports.props.rows,imports.props.empty.title,imports.props.empty.children],[true,[],de('releaseSource.emptyTitle'),de('releaseSource.emptyBody')],'no imported release: the empty state shows although a failed import is listed');
  ok(String(failures.props.columns.find(column=>column.id==='details').cell(failures.props.rows[0])).includes(de('serverMessage.releaseImport.signatureInvalid')),'a failed row shows its reason text');
 ok(ui.text(card).includes(de('releaseSource.noRollout')),'the no-rollout note');
 // An extension import row carries the tag Extension (releaseSource.extensionTag), never Plugin.
 {
  const row=imported('plugin-dhcp-v1.1.0');
  const cell=imports.props.columns.find(column=>column.id==='version').cell(row);
  check([ui.text(cell).replace(/\s+/g,' ').trim(),translate('en','releaseSource.extensionTag'),de('releaseSource.extensionTag')],['plugin-dhcp-v1.1.0 '+de('releaseSource.extensionTag'),'Extension','Erweiterung'],'the extension row tag');
 }
 ui=harness({get:async()=>({releases,source:view({state:'failed',lastError:'serverMessage.releaseImport.notFound'})})});await ui.settle();
 const failed=ui.nodes(ui.find(node=>node.type==='Card'&&node.props.title===de('releaseSource.title'))).filter(node=>['StatusPill','Notice','Facts'].includes(node.type));
 check([failed.map(node=>node.type),failed[0].props.kind,failed[1].props.tone],[['StatusPill','Notice','Facts'],'critical','danger'],'V7: failed: the pill and the danger notice lead the card');
 ok(ui.text(failed[1]).includes(de('serverMessage.releaseImport.notFound')),'the failure reason');
 check(ui.nodes(ui.find(node=>node.type==='Card'&&node.props.title===de('releaseSource.title'))).filter(node=>['StatusPill','Notice','Facts','DataTable'].includes(node.type)).map(node=>node.type),['StatusPill','Notice','Facts','DataTable'],'failed: pill, notice, facts, imports');
 // A list that GitHub rate limited: the notice says what happened and when it recovers.
 ui=harness({get:async()=>({releases,source:view({state:'failed',lastError:'serverMessage.releaseImport.rateLimited',failures:[failure('agent-v4.13.0','rateLimited')]})})});await ui.settle();
 ok(ui.text(ui.find(node=>node.type==='Notice')).includes(de('serverMessage.releaseImport.rateLimited')),'the rate-limit notice');
 const limited=ui.failures();
 check(limited.props.columns.find(column=>column.id==='details').cell(limited.props.rows[0]),de('serverMessage.releaseImport.rateLimited'),'a rate-limited import row shows the German rateLimited text in Details');
 check(de('serverMessage.releaseImport.rateLimited'),'GitHub begrenzt die Anfragen dieses Portals gerade. Das Limit wird innerhalb einer Stunde zurückgesetzt, und die nächste Prüfung versucht es erneut.','the German rateLimited text');
 check(limited.props.columns.find(column=>column.id==='details').cell({...limited.props.rows[0],reason:null}),'—','a row without a reason shows —');
 ui=harness({get:async()=>({releases,source:view({lastStartedAt:null,lastFinishedAt:null})})});await ui.settle();
 check(ui.find(node=>node.type==='Facts').props.items[0].value,de('releaseSource.never'),'Never without a check');
}
// ---- Import dev builds: the switch of the Owner's source card and the "Dev build" tags ----
{
 let ui=harness({get:async()=>({releases})});await ui.settle();
 check(ui.nodes().filter(node=>node.type==='Switch').length,0,'no switch without the source (only the Owner gets it)');
 let devBuilds=false;
 ui=harness({get:async()=>({releases,source:view({devBuilds})}),post:async payload=>{if(payload.action==='devBuilds'){devBuilds=payload.enabled;return {source:view({devBuilds})};}throw Error('unexpected');}});await ui.settle();
 const card=ui.find(node=>node.type==='Card'&&node.props.title===de('releaseSource.title'));
 const switches=ui.nodes(card).filter(node=>node.type==='Switch');
 check(switches.map(node=>[node.props.label,node.props.hint,node.props.checked,node.props.busy]),[[de('releaseSource.devBuilds.label'),de('releaseSource.devBuilds.hint'),false,false]],'one Switch with its label and hint, off');
 check(ui.nodes(card).filter(node=>['StatusPill','Facts','Switch','p'].includes(node.type)).map(node=>node.type),['StatusPill','Facts','Switch','p'],'below the facts, above the no-rollout note');
 check([translate('en','releaseSource.devBuilds.label'),de('releaseSource.devBuilds.label')],['Import dev builds','Dev-Builds importieren'],'the label in both catalogs');
 const pending=switches[0].props.onChange(true);ui.render();
 check(ui.find(node=>node.type==='Switch').props.busy,true,'busy while the request runs');
 check(await pending,true,'the switch keeps the new state');
 await ui.settle();
 check([ui.posts(),ui.toasts.at(-1),ui.find(node=>node.type==='Switch').props.checked,ui.find(node=>node.type==='Switch').props.busy],[[{action:'devBuilds',enabled:true}],['success',de('releaseSource.devBuilds.onToast')],true,false],'the request, the toast and the new state');
 check(await ui.find(node=>node.type==='Switch').props.onChange(false),true,'turned off again');await ui.settle();
 check(ui.toasts.at(-1),['success',de('releaseSource.devBuilds.offToast')],'the off toast');
 // A running check does not block the switch.
 ui=harness({get:async()=>({releases,source:view({state:'running'})})});await ui.settle();
 check(ui.find(node=>node.type==='Switch').props.blocked,undefined,'not blocked by a running check');
 // A failure rolls back (false) with toast.error(message(failure)).
 ui=harness({get:async()=>({releases,source:view()}),post:async()=>{throw new ApiError('Nicht erlaubt.',403,'RELEASE_SOURCE_OWNER_ONLY');}});await ui.settle();
 check(await ui.find(node=>node.type==='Switch').props.onChange(true),false,'a refused change rolls back');
 check([ui.toasts,ui.find(node=>node.type==='Switch').props.checked],[[['error','Nicht erlaubt.']],false],'the error toast; the source stays off');
 // The Dev build tag: table (never Latest), drawer description, import rows.
 const dev={id:'dev',version:'4.10.0-dev.abc1234',sha256:'d'.repeat(64),size:300,createdAt:20,active:true,latest:false,dev:true,changelog:{features:['Dev build from commit abc1234.'],fixes:[]}};
 const agentDev=imported('agent-v4.10.0-dev.abc1234'),pluginDev=imported('plugin-dns-v1.0.4-dev.abc1234');
 ui=harness({get:async()=>({releases:[dev,...releases],source:view({devBuilds:true,imports:[agentDev,pluginDev]})})});await ui.settle();
 const table=ui.table(),version=row=>ui.text(table.props.columns.find(column=>column.id==='version').cell(row)).replace(/\s+/g,' ').trim();
 check([version(dev),version(releases[0]),version(releases[1])],[`4.10.0-dev.abc1234 ${de('releases.devBuild')}`,`4.9.0 ${de('releases.latest')}`,'4.8.0'],'the Dev build tag after the version; Latest stays on the release');
 const tags=ui.nodes(table.props.columns.find(column=>column.id==='version').cell(dev)).filter(node=>node.type==='span'&&String(node.props.className).includes('sdx-tag'));
 check(tags.map(node=>node.props.className),['sdx-tag'],'a neutral tag, not the accent sdx-tag-changed');
 check([translate('en','releases.devBuild'),de('releases.devBuild')],['Dev build','Dev-Build'],'the tag in both catalogs');
 table.props.onOpen(dev);ui.render();
 check(ui.text(ui.find(node=>node.type==='Drawer').props.description).trim(),de('releases.devBuild'),'the drawer description is the Dev build tag');
 const importCell=row=>ui.text(ui.imports().props.columns.find(column=>column.id==='version').cell(row)).replace(/\s+/g,' ').trim();
 check([importCell(agentDev),importCell(pluginDev)],[`4.10.0-dev.abc1234 ${de('releases.devBuild')}`,`plugin-dns-v1.0.4-dev.abc1234 ${de('releaseSource.extensionTag')} ${de('releases.devBuild')}`],'the import rows of dev builds carry the tag');
 check(importCell(imported('agent-v4.10.0')),'4.10.0','a release import row has no tag');
}

// ---- The agent releases table, the row menu, the confirmations and the drawer ----
{
 let ui=harness();await ui.settle();
 const table=ui.table();
 check([table.props.label,table.props.cards,table.props.entranceId,table.props.rows.map(row=>row.id)],[de('releases.title'),true,'agent-releases',['latest','older','disabled']],'a DataTable with cards and an entranceId, in the server order');
 check(table.props.columns.map(column=>[column.id,column.label,!!column.sort]),[['version',de('releases.col.version'),true],['status',de('releases.col.status'),false],['minPortal',de('releases.col.minPortal'),false],['size',de('releases.col.size'),false],['registered',de('releases.registered'),true],['actions',de('fleet.col.actions'),false]],'Version and Registered sort');
 const cell=(id,row)=>table.props.columns.find(column=>column.id===id).cell(row);
 check(ui.text(cell('version',releases[0])).replace(/\s+/g,' ').trim(),`4.9.0 ${de('releases.latest')}`,'the Latest tag');
 check([cell('status',releases[0]).props.kind,ui.text(cell('status',releases[0])).trim(),cell('status',releases[2]).props.kind,ui.text(cell('status',releases[2])).trim()],['success',de('releases.available'),'neutral',de('releases.disabled')],'the status pills');
 check([cell('size',releases[0]),cell('size',releases[1])],[formatModule.formatBytes('de',5*1048576),formatModule.formatBytes('de',100)],'formatBytes (IEC units)');
 const registered=cell('registered',releases[0]);check([registered.type,registered.props.title,registered.props.dateTime],['time','exact:10',new Date(10).toISOString()],'the relative time with the exact time as hint');
 table.props.onSort({column:'version',direction:'asc'});ui.render();
 check(ui.table().props.rows.map(row=>row.version),['4.8.0','4.9.0','4.10.0-rc'],'the version sorts numerically');
 const menu=cell('actions',releases[1]);
 check([menu.type,menu.props.label],['Menu',de('releases.actionsFor',{version:'4.8.0'})],'the row Menu');
 // the entries and their blocked reasons.
 const t=(key,params)=>de(key,params),entries=release=>ui.page.releaseMenu(release,{busy:false,t,onDetails(){},onDisable(){},onDelete(){}});
 check(entries(releases[1]).map(entry=>entry.id),['details','disable','separator','delete'],'Show details, Disable…, a separator, Delete…');
 check(entries(releases[1]).filter(entry=>entry.label).map(entry=>[entry.label,entry.danger??false,entry.blocked]),[[de('releases.menu.details'),false,undefined],[de('releases.menu.disable'),false,undefined],[de('releases.menu.delete'),true,undefined]],'the labels; Delete is danger');
 check(entries(releases[2]).map(entry=>entry.id),['details','separator','delete'],'Disable only while active');
 check(entries({...releases[0],deleteBlocked:'latest'}).filter(entry=>entry.blocked).map(entry=>[entry.id,entry.blocked]),[['disable',de('releases.latestBlocked')],['delete',de('releases.deleteLatestBlocked')]],'the latest release: Deactivate keeps its reason, Delete has its own');
  check(entries({...releases[1],deleteBlocked:'inUse'}).filter(entry=>entry.blocked).map(entry=>[entry.id,entry.blocked]),[['delete',de('releases.deleteInUse')]],'open updates block only Delete');
 check(ui.page.releaseMenu(releases[1],{busy:true,t,onDetails(){},onDisable(){},onDelete(){}}).filter(entry=>entry.blocked).map(entry=>entry.blocked),[de('kit.busy'),de('kit.busy')],'blocked with kit.busy while a request runs');
 // Disable: the default-tone confirmation, then the request, the toast and a reload.
 ui=harness({get:async()=>({releases,source:view()}),post:async()=>({ok:true})});await ui.settle();
 ui.table().props.columns.find(column=>column.id==='actions').cell(releases[1]).props.entries.find(entry=>entry.id==='disable').onSelect();ui.render();
 let confirm=ui.confirm();
 check([confirm.props.tone??'default',confirm.props.title,confirm.props.body,confirm.props.confirmLabel,ui.posts().length],['default',de('releases.disable.title',{version:'4.8.0'}),de('releases.disable.body'),de('releases.disable.confirm'),0],'Disable asks first, default tone');
 confirm.props.onConfirm();ui.render();await ui.settle();
 check([ui.posts(),ui.toasts.at(-1),ui.gets()],[[{action:'disable',releaseId:'older',confirm:true}],['success',de('releases.disabled.toast',{version:'4.8.0'})],2],'the request, the toast and the reload');
 // Delete: danger; a server that asks for a new proof opens MfaStepUp, and the proof resends once.
 const proof=false;
 ui=harness({get:async()=>({releases,source:view()}),post:async payload=>{if(!payload.managementToken&&!proof)throw new ApiError('MFA erforderlich',403,'MFA_STEP_UP_REQUIRED');return {ok:true};}});await ui.settle();
 ui.table().props.columns.find(column=>column.id==='actions').cell(releases[1]).props.entries.find(entry=>entry.id==='delete').onSelect();ui.render();
 confirm=ui.confirm();
 check([confirm.props.tone,confirm.props.title,confirm.props.body,confirm.props.confirmLabel],['danger',de('releases.delete.title',{version:'4.8.0'}),de('releases.delete.body'),de('releases.delete.confirm')],'Delete asks first, danger tone');
 confirm.props.onConfirm();ui.render();await ui.settle();
 check([!!ui.openDialog(),ui.posts()],[true,[{action:'delete',releaseId:'older',confirm:true}]],'an answer that asks for a proof opens MfaStepUp');
 ui.openDialog().props.onVerified({managementToken:'fresh'});ui.render();await ui.settle();
 check([ui.posts().at(-1),ui.toasts.at(-1)],[{action:'delete',releaseId:'older',confirm:true,managementToken:'fresh'},['success',de('releases.deleted.toast',{version:'4.8.0'})]],'the same request once more with the proof, then the toast');
 // Show details (or a row click) opens the kit Drawer.
 ui=harness();await ui.settle();
 ui.table().props.onOpen(releases[1]);ui.render();
 const drawer=ui.find(node=>node.type==='Drawer');
 check([drawer.props.open,drawer.props.title],[true,de('agentUpdates.agentVersion',{version:'4.8.0'})],'the Drawer with agentUpdates.agentVersion');
 const details=ui.nodes(drawer),facts=details.find(node=>node.type==='Facts');
 check(facts.props.items.map(item=>item.label),[de('releases.col.status'),de('releases.col.minPortal'),de('releases.signature'),de('releases.col.size'),de('releases.col.platform'),de('releases.registered')],'Status, Minimum portal, Signature, Size, Platform, Registered');
 check([ui.text(facts.props.items[2].value).trim(),facts.props.items[4].value,facts.props.items[5].hint],[de('releases.signed'),de('releases.platform'),'exact:5'],'Signed, Windows x64, the exact time as hint');
 ok(ui.text(drawer).includes(de('agentUpdates.notice.features'))&&ui.text(drawer).includes('Neue Funktion')&&ui.text(drawer).includes(de('releases.noBugfixes')),'the changelog sections with their empty texts');
 check(details.filter(node=>node.type==='CopyValue').map(node=>[node.props.value,node.props.label]),[['b'.repeat(64),de('releases.copySha')]],'the SHA-256 in CopyValue');
 ui.table().props.onOpen(releases[0]);ui.render();
 ok(ui.text(ui.find(node=>node.type==='Drawer')).includes(de('releases.noChangelog')),'without a changelog: releases.noChangelog');
 // The empty catalog.
 ui=harness({get:async()=>({releases:[],source:view()})});await ui.settle();
 check([ui.table().props.rows,ui.table().props.empty.icon,ui.table().props.empty.title,ui.table().props.empty.children],[[],'PackageOpen',de('releases.emptyTitle'),de('releases.emptyOwner')],'the empty state releases.emptyTitle and releases.emptyOwner');
}

// ---- The minimum portal version ----
{
 /** The text exactly as the page joins it; versions are .mono parts that never break. */
 const plain=node=>Array.isArray(node)?node.map(plain).join(''):node&&typeof node==='object'?plain(node.props.children):node===undefined||node===null||node===false?'':String(node);
 const item=(id,version,minPortalVersion,extra={})=>({...releases[0],id,version,latest:false,minPortalVersion,portalTooOld:true,...extra});
 const portal={version:'0.9.0',kind:'release'};
 const open=async(list,{source=view(),...answer}={portal})=>{const ui=harness({get:async()=>({releases:list,source,...answer})});await ui.settle();return ui;};
 const pill=node=>[node.props.kind,plain(node)];
 const card=ui=>ui.find(node=>node.type==='Card'&&node.props.title===de('releases.title'));
 const notices=ui=>ui.nodes(card(ui)).filter(node=>node.type==='Notice');

 // Each status, the same in the table and in the details; the version and its hint.
 const tooOld=item('too-old','4.12.0','0.10.0'),usable=item('usable','4.11.0','0.9.0',{portalTooOld:false,latest:true});
 const offOld=item('off-old','4.10.0','0.11.0',{active:false}),off=item('off','4.9.0','0.1.0',{active:false,portalTooOld:false});
 const rows=[tooOld,usable,offOld,off],warning=['warning',de('releases.portalTooOld')],neutral=['neutral',de('releases.disabled')],success=['success',de('releases.available')];
 const oldHint=version=>de('releases.portalTooOldHint',{current:'0.9.0',version}),notCompared=current=>de('releases.portalNotCompared',{current});
 const checkStatuses=async(answer,expected)=>{
  const ui=await open(rows,answer);
  for(const [row,status,hint] of expected){
   const columns=Object.fromEntries(ui.table().props.columns.map(column=>[column.id,column]));
   ui.table().props.onOpen(row);ui.render();
   const facts=ui.nodes(ui.find(node=>node.type==='Drawer')).find(node=>node.type==='Facts').props.items;
   check([pill(columns.status.cell(row)),pill(facts[0].value)],[status,status],`${row.id}: the status in the table and the details`);
   const value=columns.minPortal.cell(row);
   check([value.props.className,plain(value),facts[1].id,plain(facts[1].value),plain(facts[1].hint)],['mono sdx-release-portal',row.minPortalVersion,'minPortal',row.minPortalVersion,hint],`${row.id}: the minimum with its hint`);
   check(!!facts[1].hint,hint!=='',`${row.id}: no empty hint`);
  }
  return ui;
 };
 let ui=await checkStatuses({portal},[[tooOld,warning,oldHint('0.10.0')],[usable,success,''],[offOld,neutral,oldHint('0.11.0')],[off,neutral,'']]);
 check(ui.table().props.columns.map(column=>column.id),['version','status','minPortal','size','registered','actions'],'Minimum portal after Status');
 const column=ui.table().props.columns.find(entry=>entry.id==='minPortal');
 check([column.sort,column.card,column.hideBelow],[undefined,undefined,undefined],'no sorting, and a fact on the card');
 // Another kind: nothing is too old there, and the details say why.
 const same=rows.map(row=>({...row,portalTooOld:false}));
 for(const other of [{version:'dev',kind:'dev'},{version:'dev-abc1234',kind:'dev'},{version:'edge-abc1234',kind:'edge'},{version:'unknown',kind:'unknown'}]){
  ui=await open(same,{portal:other});
  ui.table().props.onOpen(same[0]);ui.render();
  const fact=ui.nodes(ui.find(node=>node.type==='Drawer')).find(node=>node.type==='Facts').props.items[1];
  check([plain(fact.hint),notices(ui).length],[notCompared(other.version),0],other.version);
 }
 // The versions inside the hint and the notice never break.
 const parts=node=>Array.isArray(node)?node.flatMap(parts):node&&typeof node==='object'?node.props.className==='mono sdx-release-portal'?[plain(node)]:parts(node.props.children):[];
 check(parts(ui.page.minPortalHint(tooOld,portal,de)),['0.9.0','0.10.0'],'both versions are .mono parts');
 check(ui.page.minPortalHint(tooOld,null,de),undefined,'without the version of the portal there is no hint');
 ok(fs.readFileSync('ui/settings/release-management.css','utf8').includes('.sdx-release-portal { white-space: nowrap; }'),'a version stays on one line');

 // The one warning, directly above the table: active releases only, the highest minimum as numbers.
 const text=(count,version)=>de('releases.portalTooOldNotice',{count,current:'0.9.0',version});
 ui=await open(rows);
 check(notices(ui).map(node=>[node.props.tone,node.props.icon,plain(node)]),[['warning','AlertTriangle',text(1,'0.10.0')]],'one release: the deactivated one does not count');
 check(parts(notices(ui)[0].props.children),['0.9.0','0.10.0'],'the versions of the notice');
 check([card(ui).props.children].flat().filter(Boolean).map(node=>node.type),['div','DataTable'],'directly above the table');
 ui=await open([item('a','4.14.0','0.10.0'),item('b','4.13.0','0.9.1'),tooOld,usable]);
 check(notices(ui).map(plain),[text(3,'0.10.0')],'0.10.0 is above 0.9.1');
 ui=await open([item('a','4.14.0','0.9.1'),item('b','4.13.0','1.0.0'),usable]);
 check(notices(ui).map(plain),[text(2,'1.0.0')],'the highest minimum, not the one of the first release');
 for(const list of [[usable,offOld,off],[]])check(notices(await open(list)).length,0,'no such release: no notice');
 check(notices(await open(rows,{})).length,0,'without the version of the portal there is no notice');
 // Dev builds count only while Import dev builds is on.
 const devBuild=item('dev','4.15.0-dev.abc1234','2.0.0',{dev:true});
 for(const [devBuilds,list,expected] of [[false,[devBuild,tooOld],[text(1,'0.10.0')]],[true,[devBuild,tooOld],[text(2,'2.0.0')]],[false,[devBuild,usable],[]],[true,[devBuild,usable],[text(1,'2.0.0')]]]){
  ui=await open(list,{portal,source:view({devBuilds})});
  check(notices(ui).map(plain),expected,`dev builds ${devBuilds?'on':'off'}`);
  check(pill(ui.table().props.columns.find(entry=>entry.id==='status').cell(devBuild)),warning,'a dev build keeps its status');
 }

 // The exact copy.
 const copy=(key,params)=>[translate('en',key,params),translate('de',key,params)];
 check([copy('releases.col.minPortal'),copy('releases.portalTooOld')],[['Minimum portal','Mindestversion Portal'],['Portal too old','Portal zu alt']]);
 const versions={current:'0.1.0',version:'0.2.0'};
 check(copy('releases.portalTooOldHint',versions),['This portal runs version 0.1.0. Update it to 0.2.0 or later to use this release.','Auf diesem Portal läuft Version 0.1.0. Aktualisiere es auf 0.2.0 oder neuer, um dieses Release zu verwenden.']);
 check(copy('releases.portalNotCompared',{current:'dev'}),['This portal does not run a released version (dev), so Nodiverna cannot check the minimum version.','Auf diesem Portal läuft keine veröffentlichte Version (dev). Nodiverna kann die Mindestversion deshalb nicht prüfen.']);
 check(copy('releases.portalTooOldNotice',{count:1,...versions}),['1 agent release needs a newer portal version. Update this portal from 0.1.0 to 0.2.0 or later to use it.','1 Agent-Release braucht eine neuere Portal-Version. Aktualisiere dieses Portal von 0.1.0 auf 0.2.0 oder neuer, um es zu verwenden.']);
 check(copy('releases.portalTooOldNotice',{count:2,...versions}),['2 agent releases need a newer portal version. Update this portal from 0.1.0 to 0.2.0 or later to use all of them.','2 Agent-Releases brauchen eine neuere Portal-Version. Aktualisiere dieses Portal von 0.1.0 auf 0.2.0 oder neuer, um alle zu verwenden.']);
}

// ---- The three lists of the release source card ----
{
 const imports=[imported('agent-v4.20.0',{verified:false,source:null}),imported('plugin-dhcp-v1.1.2'),imported('agent-v4.21.0',{source:'folder',deleteBlocked:'latest'})];
 const ui=harness({get:async()=>({releases,source:view({state:'failed',lastError:'serverMessage.releaseImport.notFound',imports,failures:[failure('agent-v4.20.0','versionConflict')],deleted:[removed('plugin-dns-v1.0.5')]})})});await ui.settle();
 const card=ui.find(node=>node.type==='Card'&&node.props.title===de('releaseSource.title')),body=ui.nodes(card);
 check(body.filter(node=>['StatusPill','Notice','Facts','Switch','p','h3','Disclosure','DataTable'].includes(node.type)).map(node=>node.type==='h3'?node.props.children:node.type==='Notice'?node.props.tone:node.type==='DataTable'?node.props.label:node.type),
  ['StatusPill','danger','Facts','Switch','p',de('releaseSource.failures'),de('releaseSource.failuresCaption'),de('releaseSource.imports'),'warning',de('releaseSource.importsCaption'),'Disclosure',de('releaseSource.deleted')],'state pill, failure notice, facts, switch, note, failed imports, imported releases, deleted releases');
 const heads=table=>table.props.columns.map(column=>[column.label,column.hideLabel??false]);
 check(heads(ui.failures()),[['Version',false],['Details',false],[de('releaseSource.col.checked'),false]],'Failed imports: Version, Details, Checked');
 check(heads(ui.imports()),[['Version',false],[de('releaseSource.source'),false],[de('extensions.releases.col.imported'),false],[de('fleet.col.actions'),true]],'Imported releases: Version, Source, Imported and the row menu, no result column');
 check(heads(ui.deleted()),[['Version',false],[de('releaseSource.deletedAt'),false],[de('fleet.col.actions'),true]],'Deleted releases: Version, Deleted and the action');
 // In card mode the wide "Import again" button (or its pill) has its own line; the small row menus stay next to the name.
 check([ui.deleted(),ui.imports(),ui.table()].map(table=>table.props.columns.filter(column=>column.className==='sdx-col-actions').map(column=>column.cardFoot??false)),[[true],[false],[false]],'only the action of the deleted releases has its own card line');
 for(const table of [ui.failures(),ui.imports(),ui.deleted()])check([table.props.cards,table.props.variant,typeof table.props.entranceId],[true,'flush','string'],`${table.props.label}: a flush DataTable with cards`);
 const cell=(table,column,row)=>table.props.columns.find(item=>item.id===column).cell(row);
 check(imports.map(row=>cell(ui.imports(),'source',row)),['—',de('releaseSource.origin.github'),de('releaseSource.origin.folder')],'a null source shows —');
 check(imports.map(row=>ui.nodes(cell(ui.imports(),'version',row)).filter(node=>node.type==='IconTile').map(node=>[node.props.icon,node.props.tone])),[[['AlertTriangle','warning']],[['PackageCheck','success']],[['PackageCheck','success']]],'one tile per row: warning while not usable, else success');
 check(ui.nodes(cell(ui.failures(),'version',ui.failures().props.rows[0])).filter(node=>node.type==='IconTile').map(node=>[node.props.icon,node.props.tone]),[['AlertTriangle','danger']],'a danger tile per failed row');
 check([ui.failures().props.rows[0].tag,ui.imports().props.rows[0].tag],['agent-v4.20.0','agent-v4.20.0'],'the same tag in both lists');
 // The state "Not usable" of both kinds: text in a warning pill next to the version, with the other tags and the menu.
 for(const row of [imports[0],imported('plugin-dhcp-v1.1.2-dev.abc1234',{verified:false})]){
  const version=cell(ui.imports(),'version',row);
  check(ui.nodes(version).filter(node=>node.type==='StatusPill').map(node=>[node.props.kind,node.props.size,node.props.children]),[['warning','sm',de('releaseSource.unverified')]],`${row.tag}: the pill`);
  if(row.kind==='plugin')check(ui.text(version).replace(/\s+/g,' ').trim(),`${row.tag} ${de('releaseSource.extensionTag')} ${de('releases.devBuild')} ${de('releaseSource.unverified')}`,'its other tags stay');
  const menu=cell(ui.imports(),'actions',row);
  check([menu.props.label,menu.props.entries.map(entry=>[entry.label,entry.danger,entry.blocked])],[de('releases.actionsFor',{version:row.kind==='plugin'?row.tag:row.version}),[[de('releases.menu.delete'),true,undefined]]],`${row.tag}: its menu with Delete…`);
 }
 // The blocked reasons of both kinds, then kit.busy.
 const {deleteBlockedReason}=ui.load('ui/settings/use-release-delete.ts'),t=(key,params)=>de(key,params);
 check(['agent','plugin'].flatMap(kind=>['latest','inUse',null].map(value=>deleteBlockedReason(kind,value,true,t))),[de('releases.deleteLatestBlocked'),de('releases.deleteInUse'),de('kit.busy'),de('extensions.releases.deleteLatestBlocked'),de('extensions.releases.deleteInUse'),de('kit.busy')],'the rule first, then the running request');
 check(cell(ui.imports(),'actions',imports[2]).props.entries[0].blocked,de('releases.deleteLatestBlocked'),'Delete… stays in the menu with its reason');
 const notice=()=>ui.nodes().filter(node=>node.type==='Notice'&&node.props.tone==='warning').map(node=>[node.props.icon,node.props.children]);
 check(notice(),[['AlertTriangle',de('releaseSource.unverifiedNotice',{count:1})]],'one warning notice above the table');
 check([1,2].map(count=>translate('en','releaseSource.unverifiedNotice',{count})),['Nodiverna cannot verify 1 imported release. It is not available for new installs or updates. Delete it, then choose “Import again” to get this version from GitHub.','Nodiverna cannot verify 2 imported releases. They are not available for new installs or updates. Delete them, then choose “Import again” for each version you need from GitHub.'],'singular and plural');
 check([translate('en','releaseSource.unverified'),de('releaseSource.unverified')],['Not usable','Nicht verwendbar'],'the pill in both catalogs');
 check([translate('en','serverMessage.releaseImport.versionConflict'),de('serverMessage.releaseImport.versionConflict'),releaseImportReasonText.versionConflict],['A different release with this version is already imported. Delete it in Settings → Agent releases, then import this version again.','Ein anderes Release mit dieser Version ist bereits importiert. Lösche es unter Einstellungen → Agent-Releases und importiere diese Version dann erneut.','A different release with this version is already imported. Delete it in Settings → Agent releases, then import this version again.'],'the version conflict says how to replace the release, on the page and in the CLI');
 check(releaseImportReasonText.releaseMissing,translate('en','serverMessage.releaseImport.releaseMissing'),'the CLI uses the English releaseMissing text');
 for(const file of ['en','de'])ok(!/Already in the catalog|Schon im Katalog|releaseSource\.status\.|releaseSource\.col\.result/.test(fs.readFileSync(`lib/i18n/messages/${file}.ts`,'utf8')),`${file}: the result texts are gone`);
 const plain=harness({get:async()=>({releases,source:view({imports:[imports[1]]})})});await plain.settle();
 check([plain.failures(),plain.deleted(),plain.nodes().filter(node=>node.type==='Notice'||node.type==='Disclosure').length],[undefined,undefined,0],'no failed or deleted list without rows, and no notice when every release is verified');
}
// ---- Paging: 30 rows per page, kept by a poll and clamped ----
{
 let imports=Array.from({length:61},(_,n)=>imported(`agent-v5.0.${n}`,n?{}:{verified:false})),deleted=Array.from({length:31},(_,n)=>removed(`agent-v6.0.${n}`));
 const ui=harness({get:async()=>({releases,source:view({imports,deleted})})});await ui.settle();
 const poll=async()=>{[...ui.intervals.values()][0].fn();await ui.settle();};
 const state=table=>[table.props.pagination?.page,table.props.pagination?.pageSize,table.props.pagination?.total,table.props.rows[0]?.tag,table.props.rows.length];
 check([state(ui.imports()),state(ui.deleted())],[[1,30,61,'agent-v5.0.0',30],[1,30,31,'agent-v6.0.0',30]],'30 rows on the first pages');
 ui.imports().props.pagination.onPage(3);ui.deleted().props.pagination.onPage(2);ui.render();
 check([state(ui.imports()),state(ui.deleted())],[[3,30,61,'agent-v5.0.60',1],[2,30,31,'agent-v6.0.30',1]],'the last row of each list can be reached; the lists page on their own');
 check(ui.find(node=>node.type==='Notice').props.children,de('releaseSource.unverifiedNotice',{count:1}),'the notice counts a release on another page');
 ui.find(node=>node.type==='Disclosure').props.onOpenChange(true);ui.render();
 imports=[...imports];deleted=[...deleted];await poll();
 check([ui.imports().props.pagination.page,ui.deleted().props.pagination.page,ui.find(node=>node.type==='Disclosure').props.open],[3,2,true],'a poll keeps both pages and the open disclosure');
 imports=imports.slice(0,60);deleted=deleted.slice(0,30);await poll();
 check([state(ui.imports()),state(ui.deleted())],[[2,30,60,'agent-v5.0.30',30],[undefined,undefined,undefined,'agent-v6.0.0',30]],'a removed last row clamps the page; one page has no foot bar');
 const key=ui.imports().props.rowKey;
 check([key(imported('agent-v1.0.0',{releaseId:'x'})),key(imported('plugin-dhcp-v1.0.0',{releaseId:'x'}))],['agent:x','plugin:x'],'the row key is the kind and the release id');
}
// ---- The shared delete flow of both kinds ----
{
 const rows=[imported('agent-v4.8.0',{releaseId:'older'}),imported('plugin-dhcp-v1.1.2',{releaseId:'ext'})];
 const open=(ui,index)=>{ui.imports().props.columns.find(column=>column.id==='actions').cell(ui.imports().props.rows[index]).props.entries[0].onSelect();ui.render();return ui.confirm();};
 for(const [index,endpoint,label] of [[0,'/api/releases','4.8.0'],[1,'/api/plugins','plugin-dhcp-v1.1.2']]){
  let answer;
  const ui=harness({get:async()=>({releases,source:view({imports:rows})}),post:()=>new Promise(resolve=>{answer=()=>resolve({ok:true});})});await ui.settle();
  let confirm=open(ui,index);
  check([confirm.props.tone,confirm.props.title,confirm.props.body,confirm.props.confirmLabel,confirm.props.lines],['danger',de('releases.delete.title',{version:label}),de('releases.delete.body'),de('releases.delete.confirm'),undefined],`${label}: the question`);
  confirm.props.onOpenChange(false);ui.render();
  check([ui.confirm(),ui.posts()],[undefined,[]],`${label}: Cancel sends nothing`);
  ui.table().props.onOpen(releases[1]);ui.render();
  confirm=open(ui,index);
  confirm.props.onConfirm();ui.render();ui.confirm().props.onConfirm();ui.confirm().props.onOpenChange(false);ui.render();
  check([ui.confirm().props.busy,ui.calls.filter(call=>call.payload).map(call=>[call.url,call.payload])],[true,[[endpoint,{action:'delete',releaseId:rows[index].releaseId,confirm:true}]]],`${label}: the running delete shows, stays open and is sent once to ${endpoint}`);
  check([ui.imports().props.rows.length,ui.imports().props.columns.at(-1).cell(rows[0]).props.entries[0].blocked,ui.find(node=>node.type==='Drawer').props.open],[2,de('kit.busy'),true],`${label}: nothing goes before the answer; the other menus wait`);
  const gets=ui.gets();answer();await ui.settle();
  check([ui.confirm(),ui.toasts,ui.gets()-gets,ui.find(node=>node.type==='Drawer').props.open],[undefined,[['success',de('releases.deleted.toast',{version:label})]],1,index===1],`${label}: the toast, the reload and the details of that release close`);
 }
 // MFA: the dialog opens, cancel keeps the release, and the proof sends the same request once more.
 const ui=harness({get:async()=>({releases,source:view({imports:rows})}),post:async payload=>{if(!payload.managementToken)throw new ApiError('MFA',403,'MFA_STEP_UP_REQUIRED');return {ok:true};}});await ui.settle();
 open(ui,1).props.onConfirm();ui.render();await ui.settle();
 check([!!ui.openDialog(),ui.confirm().props.busy],[true,false],'an ended MFA session opens MfaStepUp above the question');
 ui.openDialog().props.onClose();ui.render();await ui.settle();
 check([ui.confirm(),ui.toasts,ui.imports().props.rows.length,ui.posts().length],[undefined,[],2,1],'cancelling keeps the release');
 open(ui,1).props.onConfirm();ui.render();await ui.settle();
 ui.openDialog().props.onVerified({managementToken:'fresh'});ui.render();await ui.settle();
 check([ui.calls.filter(call=>call.payload).at(-1),ui.toasts.length],[{url:'/api/plugins',payload:{action:'delete',releaseId:'ext',confirm:true,managementToken:'fresh'}},1],'the same request with the proof');
 // An error: the server's text and a reload that brings the changed reason.
 let blocked=null;
 const failing=harness({get:async()=>({releases,source:view({imports:[{...rows[0],deleteBlocked:blocked}]})}),post:async()=>{blocked='inUse';throw new ApiError('Updates laufen.',409,'CONFLICT');}});await failing.settle();
 open(failing,0).props.onConfirm();failing.render();await failing.settle();
 check([failing.confirm(),failing.toasts,failing.imports().props.columns.at(-1).cell(failing.imports().props.rows[0]).props.entries[0].blocked],[undefined,[['error','Updates laufen.']],de('releases.deleteInUse')],'a failure shows the error and the new blocked reason');
}
// ---- Import again ----
{
 let source=view({deleted:[removed('agent-v4.7.0'),removed('plugin-dns-v1.0.5'),removed('agent-v4.9.0-dev.abc1234')]}),answer,fail=false,mfa=false;
 const ui=harness({get:async()=>({releases,source}),post:payload=>new Promise((resolve,reject)=>{answer=()=>{
  if(mfa&&!payload.managementToken)return reject(new ApiError('MFA',403,'MFA_STEP_UP_REQUIRED'));
  if(fail)return reject(new ApiError('Es läuft bereits eine Prüfung.',409,'CONFLICT'));
  source={...source,state:'queued',deleted:source.deleted.map(row=>row.tag===payload.tag?{...row,reimportRequested:true}:row)};resolve({source});
 };})});await ui.settle();
 const action=tag=>ui.deleted().props.columns.at(-1).cell(ui.deleted().props.rows.find(row=>row.tag===tag));
 const state=tag=>{const node=action(tag);return node.type==='StatusPill'?[node.props.kind,node.props.children]:[node.props.loading,node.props.blocked];};
 const button=action('plugin-dns-v1.0.5');
 check([button.type,button.props.size,button.props.variant,button.props.children,button.props['aria-label']],['Btn','sm',undefined,de('releaseSource.reimport'),de('releaseSource.reimportLabel',{version:'plugin-dns-v1.0.5'})],'a secondary small button with its name');
 ok(button.props['aria-label'].startsWith(button.props.children),'the accessible name starts with the visible text');
 check([state('agent-v4.7.0'),state('agent-v4.9.0-dev.abc1234')],[[false,undefined],[false,de('releaseSource.reimportDevBlocked')]],'a dev build waits for the switch');
 button.props.onClick();ui.render();
 check([state('plugin-dns-v1.0.5'),state('agent-v4.7.0')],[[true,de('kit.busy')],[false,de('kit.busy')]],'without a confirmation: loading, and the others wait');
 check([ui.confirm(),ui.posts()],[undefined,[{action:'reimport',tag:'plugin-dns-v1.0.5'}]],'the request');
 answer();await ui.settle();
 check([state('plugin-dns-v1.0.5'),ui.toasts.at(-1),state('agent-v4.7.0')],[['waiting',de('releaseSource.reimportRequested')],['success',de('releaseSource.reimportToast',{version:'plugin-dns-v1.0.5'})],[false,undefined]],'the pill instead of the button, the toast, and a queued check blocks nothing');
 [...ui.intervals.values()][0].fn();await ui.settle();
 check(state('plugin-dns-v1.0.5'),['waiting',de('releaseSource.reimportRequested')],'the pill stays after a reload');
 fail=true;action('agent-v4.7.0').props.onClick();ui.render();answer();await ui.settle();
 check([ui.toasts.at(-1),state('agent-v4.7.0')],[['error','Es läuft bereits eine Prüfung.'],[false,undefined]],'a failure shows the error and the button works again');
 fail=false;mfa=true;action('agent-v4.7.0').props.onClick();ui.render();answer();await ui.settle();
 check([!!ui.openDialog(),state('agent-v4.7.0')[0]],[true,true],'MFA: the dialog, the button keeps loading');
 ui.openDialog().props.onClose();ui.render();await ui.settle();
 check(state('agent-v4.7.0'),[false,undefined],'cancelled: the button works again');
 action('agent-v4.7.0').props.onClick();ui.render();answer();await ui.settle();
 ui.openDialog().props.onVerified({managementToken:'fresh'});ui.render();answer();await ui.settle();
 check([ui.posts().at(-1),state('agent-v4.7.0')],[{action:'reimport',tag:'agent-v4.7.0',managementToken:'fresh'},['waiting',de('releaseSource.reimportRequested')]],'the same request with the proof');
 source={...source,state:'running',devBuilds:true};[...ui.intervals.values()][0].fn();await ui.settle();
 check(state('agent-v4.9.0-dev.abc1234'),[false,de('releaseSource.blocked.running')],'blocked while a check runs');
 source=view({devBuilds:true,imports:[imported('agent-v4.7.0')],failures:[failure('plugin-dns-v1.0.5','releaseMissing',{kind:'plugin'})],deleted:[removed('plugin-dns-v1.0.5')]});
 [...ui.intervals.values()][0].fn();await ui.settle();
 check([ui.imports().props.rows.map(row=>row.tag),ui.failures().props.rows.map(row=>row.tag),state('plugin-dns-v1.0.5')],[['agent-v4.7.0'],['plugin-dns-v1.0.5'],[false,undefined]],'after the check: imported, or failed with the button again');
}
// ---- The focus stays in its section ----
{
 const ui=harness();await ui.settle();
 const {focusHome,focusHomeSelector}=ui.load('ui/kit/use-kept-focus.ts');
 const section=(isConnected,home)=>({isConnected,querySelector:selector=>{check(selector,focusHomeSelector,'the home selector');return home;}});
 check([focusHome(null),focusHome({element:{isConnected:true},sections:[section(true,'heading')]})],[null,null],'nothing to do while the control is there');
 check(focusHome({element:{isConnected:false},sections:[section(true,'heading')]}),'heading','a removed row or button: the heading or summary of its section');
 check(focusHome({element:{isConnected:false},sections:[section(false,'gone'),section(true,null),section(true,'card')]}),'card','a section that went away too: the next one around it');
 const full=harness({get:async()=>({releases,source:view({failures:[failure('agent-v1.0.0','rateLimited')],deleted:[removed('agent-v2.0.0')]})})});await full.settle();
 const sections=full.nodes().filter(node=>node.props?.['data-focus-section']!==undefined);
 check(sections.length,5,'the card, its three lists and the table of agent releases are sections');
 for(const node of sections)ok(full.nodes(node).some(child=>child.type==='Disclosure'||child.type==='h3'&&child.props.tabIndex===-1||child.type==='Card'&&child.props.focusTarget),'every section has a stable home');
 check(typeof full.find(node=>node.type==='ConfirmDialog'&&node.props.tone==='danger').props.closeFocusTo,'function','the question gives the focus to that home when its row is gone');
}

// ---- Source guards ----
{
 const files=['ui/settings/agent-releases-page.tsx','ui/settings/release-source.tsx','ui/settings/extension-releases.tsx'],sources=files.map(file=>fs.readFileSync(file,'utf8'));
 const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?walk(path.join(dir,entry.name)):/\.tsx?$/.test(entry.name)?[path.join(dir,entry.name)]:[]);
 // The settings pages of this slice ask through the kit ConfirmDialog; the device views keep theirs until their slice.
 check([...walk('app'),...walk('ui')].filter(file=>fs.readFileSync(file,'utf8').includes('window.confirm')).map(file=>file.split(path.sep).join('/')).filter(file=>!['ui/devices/device/agent-update-notice.tsx','ui/devices/remote/file-browser.tsx','ui/devices/remote/file-panel.tsx'].includes(file)),[],'no window.confirm in the release pages or any other page of app/ beyond the three known device places');
 for(const [index,source] of sources.entries()){
  ok(!/components\/ui\/|DetailDrawer|ErrorNote|sdx-loading|common\.reload|common\.demoBlocked/.test(source),`${files[index]}: no shadcn, DetailDrawer, ErrorNote, classic loading, reload label or demo block`);
  ok(!/'Version'|>Version<|'Latest'|>Latest<|'Changelog'|>Changelog<|Windows x64|MiB/.test(source),`${files[index]}: no English literals Version, Latest, Changelog, Windows x64, MiB`);
 }
 ok(!/needRight|emptyViewer|canInspect/.test(sources[0]),'the non-owner branch is gone');
 for(const file of walk('ui'))ok(!/githubTokenPattern|set-token|remove-token|sdx-release-token|releaseSource\.token/.test(fs.readFileSync(file,'utf8')),`${file}: no release token code, class or key`);
 ok(!/releaseActionNeedsStepUp|releaseStepUpActions/.test(sources[0]+sources[1]),'the release pages use no release step-up set');
 const css=fs.readFileSync('ui/settings/release-management.css','utf8');
 ok(!/--sd-text-kpi|sdx-release-source-when|\.sd-release-/.test(css),'no KPI-size text and no classic release rules');
 ok(/\.sdx-release-version > :is\(\.sdx-tag, \.sdx-pill\) \{ flex: none; white-space: nowrap; \}/.test(css),'a tag or state never breaks inside its pill');
 ok(!/\.sdx-pill \{[^}]*height|\.sdx-tag \{[^}]*height/.test(css),'no page-local pill or tag size: the focal pill is StatusPill size="lg", the Latest tag the kit tag');
}
console.log(`PASS release management view (${checks} checks): one SettingsPage with loading and error, Check now as the page primary with its blocked reason, polling and the console refresh; the release source card with the state first, the failure notice, Facts and the imports with their reasons, without a token form; the releases DataTable, its row menu and both confirmations with step-up; the details Drawer; the empty catalog; the three lists with paging and the releases that are not usable; the shared delete flow; Import again; the focus; the source guards.`);
