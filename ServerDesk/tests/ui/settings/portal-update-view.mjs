// Settings → Portal update (ui/settings/portal-update-page.tsx, portal-update-model.ts, portal-update.css) on the kit:
// the order of the page, each state with its cards, the steps of each kind of installation with their notes and guide,
// the remembered choice of an unknown kind, Check now (loading, blocked, its answer, an error), the poll every 5 s only
// while a check waits or runs, the toast of a finished check, first load, a failed load, a failed refresh that keeps the
// data, an older answer that changes nothing, both languages and the rules of the narrow layout. The page runs on the
// hook cells of tests/support/panel-harness.mjs with the real kit. No server or browser is touched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {renderToStaticMarkup} from 'react-dom/server';
import React from 'react';
import {panelHarness} from '../../support/panel-harness.mjs';
import {de,translateModule} from '../../support/i18n-stubs.mjs';

const day=86_400_000,now=Date.UTC(2031,5,10,12);
let calls=[],onGet,onPost;
const apiModule={message:error=>error.message,api:async(url,body,signal)=>{calls.push({url,body});return body?onPost(body):onGet(signal);}};
const stored=new Map();
globalThis.localStorage={getItem:key=>stored.get(key)??null,setItem:(key,value)=>{stored.set(key,value);}};
// The interval of the page, run by hand.
const intervals=new Map();let nextInterval=1;
const real={setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval};
globalThis.setInterval=(run,ms)=>{const id=nextInterval++;intervals.set(id,{run,ms});return id;};
globalThis.clearInterval=id=>{if(!intervals.delete(id))real.clearInterval(id);};

const harness=panelHarness({hooked:['ui/settings/portal-update-page.tsx','ui/shell/page-frame.ts'],stubs:{'@/ui/base/api':apiModule}});
const english=panelHarness({hooked:[],stubs:{'@/ui/base/api':apiModule},locale:'en'});
const page=harness.load('ui/settings/portal-update-page.tsx'),kit=harness.load('ui/kit/kit.tsx'),model=harness.load('ui/settings/portal-update-model.ts');
const url=version=>`https://github.com/nodiverna/nodiverna/releases/tag/v${version}`;
const release=(version,fields={})=>({version,publishedAt:now-3*day,notes:`## Notes ${version}\n* Entry`,notesTruncated:false,url:url(version),...fields});
const view=(fields={})=>({current:{version:'0.1.0',kind:'release'},state:'available',releases:[release('0.2.0',{step:'minor'})],installed:release('0.1.0'),
 check:{state:'idle',lastError:null,checkedAt:now-day},install:'quickstart',...fields});
const check=(state,fields={})=>({state,lastError:null,checkedAt:now-day,...fields});
const states={
 available:view(),
 current:view({state:'current',current:{version:'0.2.0',kind:'release'},releases:[],installed:release('0.2.0')}),
 unknown:view({state:'unknown',releases:[],installed:null,check:check('idle',{checkedAt:null})}),
 development:view({state:'development',current:{version:'edge-abc1234',kind:'edge'},releases:[release('0.2.0')],installed:null}),
};

let tree=null,frame=null;
const header=primary=>({type:'PageHeader',props:{primary}});
const render=()=>{tree=harness.tree(page.default,{frame,now});return tree;};
const settle=async()=>{for(let round=0;round<4;round++){await harness.flush();render();}};
async function start(answer){
 harness.reset();intervals.clear();calls=[];onGet=async()=>answer;onPost=async()=>view({check:check('queued')});
 frame={header,refresh:0,tab:'',onTab(){}};render();await settle();
}
const all=type=>harness.walk(tree).filter(item=>item.type===type);
const settings=()=>all(kit.SettingsPage)[0];
const primary=()=>all('PageHeader')[0].props.primary;
const order=()=>React.Children.toArray(all(kit.EntranceList)[0].props.children).map(child=>child.key.replace(/^\.\$/,''));
const poll=()=>[...intervals.values()].map(item=>item.ms);
const element=(Component,props)=>React.createElement(Component,props);
/** The visible page body as HTML, as React writes it. */
const body=(value,from=harness)=>{
 const {PortalState,ReleaseCard,VersionsBetween,UpdateStepsCard}=from.load('ui/settings/portal-update-page.tsx');
 return {
  state:renderToStaticMarkup(element(PortalState,{view:value,now})),
  release:value.releases[0]?renderToStaticMarkup(element(ReleaseCard,{release:value.releases[0],tone:'accent'})):'',
  between:value.releases.length>1?renderToStaticMarkup(element(VersionsBetween,{view:value})):'',
  steps:renderToStaticMarkup(element(UpdateStepsCard,{install:value.install,version:'0.2.0'})),
 };
};
const textOf=markup=>markup.replace(/<[^>]+>/g,' ').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/\s+/g,' ').trim();
const commands=markup=>[...markup.matchAll(/<pre[^>]*><code>([^<]*)<\/code><\/pre>/g)].map(match=>match[1].replaceAll('&lt;','<').replaceAll('&gt;','>'));

test('each state shows its cards in order below the state card, with Check now in the header',async()=>{
 const expected={available:['state','release','steps'],current:['state','installed'],unknown:['state','unknown'],development:['state','development','release']};
 for(const [name,value] of Object.entries(states)){
  await start(value);
  assert.deepEqual([all('PageHeader').length,primary().type,primary().props.variant,primary().props.children],[1,kit.Btn,'primary',de('releaseSource.checkNow')],name);
  assert.deepEqual([order(),settings().props.loading,settings().props.loadError,all(kit.EntranceList)[0].props.id],[expected[name],false,undefined,'portal-update'],name);
  assert.deepEqual([calls.map(call=>call.url),poll()],[['/api/portal-update'],[]],`${name}: one request and no poll`);
 }
 await start(view({releases:[release('0.3.0',{step:'minor'}),release('0.2.0',{step:'minor'})]}));
 assert.deepEqual(order(),['state','release','between','steps']);
 await start({...states.current,installed:null});assert.deepEqual(order(),['state'],'current without stored notes');
 await start({...states.development,releases:[]});assert.deepEqual(order(),['state','development'],'development before the first check');
});

test('the state card: the large pill, then the versions, the failure and the facts',()=>{
 const looks={available:['accent','sdx-icon-tile-accent','0.1.0 → 0.2.0'],current:['success','sdx-icon-tile-success','0.2.0'],unknown:['neutral','sdx-icon-tile-neutral','0.1.0'],development:['neutral','sdx-icon-tile-neutral','edge-abc1234']};
 for(const [name,[kind,tile,versions]] of Object.entries(looks)){
  const {state}=body(states[name]);
  assert.match(state,new RegExp(`class="sdx-pill sdx-pill-${kind} sdx-pill-lg"[^>]*><i aria-hidden="true"></i>${de('portalUpdate.state.'+name)}</span><p class="mono sdx-portal-versions">`),`${name}: the versions follow the pill`);
  assert.ok(state.includes(tile),name);
  assert.equal(textOf(/<p class="mono sdx-portal-versions">(.*?)<\/p>/.exec(state)[1]).replace(/ +/g,' '),versions,name);
 }
 const facts=value=>[...body(value).state.matchAll(/<dt>(.*?)<\/dt><dd>(.*?)<\/dd>/g)].map(match=>[textOf(match[1]),textOf(match[2])]);
 const labels=['portalUpdate.installed','portalUpdate.latest','portalUpdate.lastCheck'].map(key=>de(key));
 assert.deepEqual(facts(states.available).map(([label])=>label),labels);
 assert.deepEqual(facts(states.available).slice(0,2).map(([,value])=>value),['0.1.0','0.2.0']);
 assert.equal(facts(states.current)[1][1],'0.2.0','up to date: the installed version is the latest');
 assert.deepEqual(facts(states.unknown).slice(1).map(([,value])=>value),['—',de('releaseSource.never')]);
 assert.equal(facts(states.development)[1][1],'0.2.0');
 // A cut list can hold the installed version, but the latest one is still not known.
 assert.equal(model.latestPortalVersion({...states.unknown,installed:release('0.1.0')}),null);
 const failed=value=>body(view({check:check(value.state,value)})).state;
 const failure=failed({state:'failed',lastError:'serverMessage.releaseImport.rateLimited'});
 const at=[failure.indexOf('sdx-portal-versions'),failure.indexOf('sdx-notice-danger'),failure.indexOf('<dl')];
 assert.ok(at[0]>0&&at[0]<at[1]&&at[1]<at[2],'the failure is between the versions and the facts');
 assert.ok(textOf(failure).includes(de('serverMessage.releaseImport.rateLimited')));
 for(const value of [{state:'failed',lastError:null},{state:'running',lastError:'serverMessage.releaseImport.rateLimited'},{state:'idle'}])assert.ok(!failed(value).includes('sdx-notice-danger'),JSON.stringify(value));
});

test('the release card and the versions between show the step, the date, the notes and the link to GitHub',()=>{
 for(const step of ['patch','minor','major'])assert.ok(textOf(body(view({releases:[release('0.2.0',{step})]})).release).includes(de('portalUpdate.step.'+step)),step);
 const {release:card}=body(states.available);
 assert.ok(card.includes(`href="${url('0.2.0')}" target="_blank" rel="noreferrer"`));
 assert.match(textOf(card),/^Nodiverna 0\.2\.0 Minor-Version Veröffentlicht .*Auf GitHub ansehen Versionshinweise Notes 0\.2\.0 Entry$/);
 assert.match(card,/<h2[^>]*>.*<\/h2>.*<h3>Versionshinweise<\/h3>.*<h4>Notes 0\.2\.0<\/h4>/,'the heading levels follow each other');
 const bare=body(view({releases:[release('0.2.0',{publishedAt:null,notes:' \n',notesTruncated:true})]})).release;
 assert.ok(!textOf(bare).includes('Veröffentlicht')&&textOf(bare).includes(de('portalUpdate.notesEmpty'))&&textOf(bare).includes(de('portalUpdate.notesTruncated')));
 assert.ok(!body(states.development).release.includes('sdx-tag'),'a development build gets no step');
 const {between}=body(view({releases:[release('1.0.0',{step:'major'}),release('0.3.0',{step:'minor',notes:''}),release('0.1.1',{step:'patch',publishedAt:null})]}));
 assert.match(between,/^<details class="sdx-disclosure"><summary>/,'closed at first');
 assert.ok(textOf(between).startsWith('Versionen zwischen 0.1.0 und 1.0.0'));
 assert.deepEqual([...between.matchAll(/<h3>(.*?)<\/h3>/g)].map(match=>textOf(match[1])),['Nodiverna 0.3.0 Minor-Version','Nodiverna 0.1.1 Patch-Version'],'without the highest version');
 assert.deepEqual([...between.matchAll(/href="([^"]+)" target="_blank" rel="noreferrer"/g)].map(match=>match[1]),[url('0.3.0'),url('0.1.1')]);
});

test('every kind of installation has its exact commands, notes and guide',()=>{
 const docs='https://github.com/nodiverna/nodiverna/blob/main/ServerDesk/docs/self-hosting.md#',guide=fs.readFileSync('docs/self-hosting.md','utf8');
 const runtime='docker compose --env-file .env.runtime';
 const expected={
  quickstart:{commands:['docker compose pull','docker compose up -d'],titles:['pull','start'],shows:['lead','folder','pinned','autoMigrate'],hides:['migrateNote','azure'],section:['quick-start-file','### Quick-start file']},
  compose:{commands:[`${runtime} pull`,`${runtime} run --rm app node scripts/selfhost.mjs migrate`,`${runtime} up -d`],titles:['pull','migrate','start'],shows:['lead','folder','pinned','migrateNote'],hides:['autoMigrate','azure'],section:['run-with-docker-compose','## Run with Docker Compose']},
  azure:{commands:['node deploy/azure.mjs --resource-group <group> --app <app> --image ghcr.io/nodiverna/nodiverna:0.2.0 --migration-job <job>'],titles:['rollout'],shows:['azure'],hides:['lead','folder','pinned','autoMigrate','migrateNote'],section:['azure-container-apps','## Azure Container Apps']},
 };
 for(const [install,item] of Object.entries(expected)){
  const {steps}=body(view({install})),text=textOf(steps),copy=key=>textOf(de('portalUpdate.steps.'+key,{version:'0.2.0'}));
  assert.deepEqual(commands(steps),item.commands,install);
  assert.deepEqual([...steps.matchAll(/<h3 class="sdx-step-title">(.*?)<\/h3>/g)].map(match=>match[1]),item.titles.map(copy),install);
  const plain=text.replaceAll(' ','');
  for(const key of item.shows)assert.ok(plain.includes(copy(key).replaceAll(' ','')),`${install} shows ${key}`);
  for(const key of item.hides)assert.ok(!plain.includes(copy(key).replaceAll(' ','')),`${install} hides ${key}`);
  assert.ok(steps.includes(`href="${docs}${item.section[0]}" target="_blank" rel="noreferrer"`),install);
  assert.ok(guide.includes(`\n${item.section[1]}\n`),`${install}: the section of the guide exists`);
  assert.ok(!steps.includes('sdx-segmented'),`${install}: nothing to choose`);
 }
 // The commands of the page are the commands of the guide.
 for(const command of [...expected.compose.commands,...expected.quickstart.commands])assert.ok(guide.includes(command),command);
});

test('an unknown kind offers the two Compose kinds and remembers the choice',()=>{
 const cells=panelHarness({hooked:['ui/settings/portal-update-page.tsx'],stubs:{'@/ui/base/api':apiModule}});
 const {UpdateStepsCard}=cells.load('ui/settings/portal-update-page.tsx'),{Segmented}=cells.load('ui/kit/kit.tsx');
 const card=()=>cells.tree(UpdateStepsCard,{install:'unknown',version:'0.2.0'}),choice=()=>cells.find(card(),item=>item.type===Segmented).props;
 stored.clear();cells.reset();
 assert.deepEqual([choice().label,choice().value,choice().items],[de('portalUpdate.steps.kind'),'quickstart',[{id:'quickstart',label:'Schnellstart'},{id:'compose',label:'Docker Compose'}]]);
 assert.equal(commands(renderToStaticMarkup(card())).length,2);
 choice().onChange('compose');
 assert.deepEqual([choice().value,[...stored],commands(renderToStaticMarkup(card())).length],['compose',[['serverdesk.portalUpdate.kind','compose']],3]);
 cells.reset();assert.equal(choice().value,'compose','the next visit');
 for(const value of ['azure','','<b>']){stored.set('serverdesk.portalUpdate.kind',value);cells.reset();assert.equal(choice().value,'quickstart',value);}
 const blocked=()=>{throw new Error('blocked');};
 assert.equal(model.readComposeKind(blocked),'quickstart');
 assert.doesNotThrow(()=>model.saveComposeKind('compose',blocked));
 stored.clear();
});

test('Check now loads, shows the answer, then waits with its reason while the page polls every 5 s',async()=>{
 await start(view());
 let resolve;onPost=body=>{assert.deepEqual(body,{action:'check'});return new Promise(done=>{resolve=done;});};
 primary().props.onClick();render();
 assert.deepEqual([primary().props.loading,primary().props.blocked],[true,undefined]);
 primary().props.onClick();
 assert.equal(calls.filter(call=>call.body).length,1,'a second click sends nothing');
 resolve(view({check:check('queued')}));await settle();
 assert.deepEqual([primary().props.loading,primary().props.blocked,poll(),harness.toasts],[false,de('releaseSource.blocked.running'),[page.portalUpdatePollMs],[]]);
 assert.equal(page.portalUpdatePollMs,5000);
 primary().props.onClick();await settle();assert.equal(calls.filter(call=>call.body).length,1,'blocked');
 onGet=async()=>view({check:check('running')});
 [...intervals.values()][0].run();await settle();
 assert.deepEqual([primary().props.blocked,poll(),harness.toasts],[de('releaseSource.blocked.running'),[5000],[]]);
 onGet=async()=>view({check:check('idle',{checkedAt:now})});
 [...intervals.values()][0].run();await settle();
 assert.deepEqual([primary().props.blocked,poll(),harness.toasts],[undefined,[],[de('portalUpdate.checkDone')]],'a finished check: one toast, and the poll ends');
 frame={...frame,refresh:1};render();await settle();
 assert.equal(harness.toasts.length,1,'a later refresh shows no toast again');
});

test('a failed check shows its reason as the toast, and the empty state has its own Check now',async()=>{
 await start({...states.unknown,check:check('running',{checkedAt:null})});
 const empty=all(kit.Empty)[0],action=empty.props.action;
 assert.deepEqual([empty.props.title,empty.props.children,action.type,action.props.variant,action.props.blocked],[de('portalUpdate.emptyTitle'),de('portalUpdate.emptyBody'),kit.Btn,'secondary',de('releaseSource.blocked.running')]);
 onGet=async()=>({...states.unknown,check:check('failed',{checkedAt:null,lastError:'serverMessage.releaseImport.unreachable'})});
 [...intervals.values()][0].run();await settle();
 assert.deepEqual([harness.toasts,poll()],[['error:'+de('serverMessage.releaseImport.unreachable')],[]]);
 all(kit.Empty)[0].props.action.props.onClick();await settle();
 assert.deepEqual(calls.filter(call=>call.body).map(call=>call.body),[{action:'check'}]);
 await start(view());onPost=async()=>{throw new Error('Melde dich erneut an.');};
 primary().props.onClick();await settle();
 assert.deepEqual([harness.toasts,primary().props.loading,order()],[['error:Melde dich erneut an.'],false,['state','release','steps']],'a refused request keeps the page');
});

test('first load, a failed load with Try again, and a failed refresh that keeps the last data',async()=>{
 await start(new Promise(()=>{}));
 assert.deepEqual([settings().props.loading,settings().props.label,all(kit.EntranceList).length,all('PageHeader').length],[true,de('nav.settings.portalUpdate'),0,1],'the skeleton');
 harness.reset();calls=[];onGet=async()=>{throw new Error('Nicht erreichbar.');};render();await settle();
 assert.deepEqual([settings().props.loading,settings().props.loadError,all(kit.EntranceList).length],[false,'Nicht erreichbar.',0]);
 onGet=async()=>view();settings().props.onRetry();await settle();
 assert.deepEqual([settings().props.loadError,order(),calls.length],[undefined,['state','release','steps'],2]);
 onGet=async()=>{throw new Error('Nicht erreichbar.');};
 frame={...frame,refresh:frame.refresh+1};render();await settle();
 assert.deepEqual([settings().props.loading,settings().props.loadError,order()],[false,`Nicht erreichbar. ${de('notifications.staleData')}`,['state','release','steps']]);
});

test('an answer that is older than Check now changes nothing',async()=>{
 await start(view());
 let late;onGet=()=>new Promise(done=>{late=done;});
 frame={...frame,refresh:1};render();await settle();
 primary().props.onClick();await settle();
 assert.equal(primary().props.blocked,de('releaseSource.blocked.running'));
 late(view({check:check('idle')}));await settle();
 assert.deepEqual([primary().props.blocked,poll(),harness.toasts],[de('releaseSource.blocked.running'),[5000],[]],'still waiting, and no false toast');
});

test('both languages have the copy of the page, and the development notice names the build',async()=>{
 const {state,steps,release:card}=body(states.available,english);
 for(const [markup,expected] of [[state,'Update available'],[state,'Installed version'],[state,'Nodiverna looks for new versions on GitHub once a day.'],[card,'Minor version'],[card,'View on GitHub'],[steps,'How to update'],[steps,'Start Nodiverna again']])assert.ok(textOf(markup).includes(expected),expected);
 assert.equal(translateModule.translate('en','portalUpdate.steps.rollout'),'Start the rollout');
 await start(states.development);
 const notice=all(kit.Notice).find(item=>item.props.tone==='info');
 const shown=textOf(renderToStaticMarkup(notice));
 assert.equal(shown.replaceAll(' ',''),de('portalUpdate.development',{version:'edge-abc1234'}).replaceAll(' ',''));
});

test('the styles use tokens, keep versions whole, break long text and stop motion on request',()=>{
 const css=fs.readFileSync('ui/settings/portal-update.css','utf8');
 // A breakpoint such as (min-width: 761px) is no fixed width; the width of an element is one.
 const fixed=/#[0-9a-f]{3,8}\b|rgba?\(|@keyframes|(?<!max-|\(min-)width: ?\d{3}/i;
 assert.deepEqual(['@media (min-width: 761px)','.x { max-width: 720px; }','.x { width: 320px; }','.x { min-width: 320px; }'].map(rule=>fixed.test(rule)),[false,false,true,true]);
 assert.doesNotMatch(css,fixed,'no own color, keyframe or fixed width');
 assert.match(css,/\.sdx-portal-version, \.sdx-portal-versions > span \{ white-space: nowrap; \}/);
 // Three classes beat the two of the 12px rule for .mono, whatever sheet loads last.
 assert.match(css,/:is\(\.sdx, \.sdx-layer\) \.sdx-portal-answer \.sdx-portal-versions \{[^}]*font-size: 22px;/,'the version line is the focal point');
 assert.match(fs.readFileSync('ui/styles/console.css','utf8'),/^:is\(\.sdx, \.sdx-layer\) \.mono \{[^}]*font-size: 12px;/m);
 assert.match(css,/\.sdx-release-notes \{[^}]*overflow-wrap: anywhere;/);
 for(const grid of ['sdx-portal-update','sdx-portal-state-body','sdx-portal-notes','sdx-portal-steps','sdx-release-notes'])assert.match(css,new RegExp(`\\.${grid} \\{ display: grid; grid-template-columns: minmax\\(0, 1fr\\);`),`${grid}: a long command or address cannot widen it`);
 assert.match(css,/@media \(prefers-reduced-motion: reduce\) \{ \.sdx-portal-answer \.sdx-pill \{ transition: none; \} \}/);
 assert.match(body(states.available).steps,/<pre tabindex="0" aria-label="[^"]+">/,'a long command scrolls inside its block, also with the keyboard');
});
