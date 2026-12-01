// The Owner notice about a new portal version (ui/shell/portal-update-notice.tsx) with the real kit, in English and
// German: nothing without the field, the copy and the link to the page, the icon button that hides this version in this
// browser and moves the focus, another version that shows the notice again, a browser that blocks its storage, and its
// place in the console (outside demo mode, in every view). No server or browser is touched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {panelHarness} from '../../support/panel-harness.mjs';

const file='ui/shell/portal-update-notice.tsx',key='serverdesk.portalUpdate.hidden';
const stored=new Map(),focused=[];
const storage={getItem:name=>stored.get(name)??null,setItem:(name,value)=>{stored.set(name,value);}};
const setStorage=value=>Object.defineProperty(globalThis,'localStorage',{value,configurable:true,writable:true});
setStorage(storage);
globalThis.document={getElementById:id=>({focus:options=>focused.push([id,options])})};
/** The notice of a newly loaded page. */
function notice(locale='de'){
 const harness=panelHarness({hooked:[file],locale}),{default:PortalUpdateNotice}=harness.load(file),kit=harness.load('ui/kit/kit.tsx');
 harness.reset();
 return {kit,show:update=>harness.tree(PortalUpdateNotice,{update}),button:tree=>harness.find(tree,item=>item.type===kit.IconBtn),link:tree=>harness.find(tree,item=>item.type==='a'),text:harness.text};
}
const update=(version,step='minor')=>({version,step});

test('the notice shows only with the field, with its exact copy, the link and the labelled button',()=>{
 for(const [locale,text,open,hide] of [['en','Nodiverna 0.2.0 is available.','Show update','Hide this notice'],['de','Nodiverna 0.2.0 ist verfügbar.','Update anzeigen','Hinweis ausblenden']]){
  const page=notice(locale);
  assert.equal(page.show(undefined),null,'another viewer, or no newer version');
  const tree=page.show(update('0.2.0'));
  assert.deepEqual([tree.type===page.kit.Notice,tree.props.tone,tree.props.children],[true,'info',text],locale);
  const link=page.link(tree);
  assert.deepEqual([link.props.href,link.props.target,page.text(link).trim(),page.button(tree).props.label],['#settings/portal-update',undefined,open,hide],locale);
 }
 assert.deepEqual([[...stored],focused],[[],[]],'showing the notice stores nothing');
});

test('hiding remembers this version in this browser and moves the focus; another version shows the notice again',()=>{
 stored.clear();focused.length=0;
 const page=notice();
 page.button(page.show(update('0.2.0'))).props.onClick();
 assert.deepEqual([page.show(update('0.2.0')),[...stored],focused],[null,[[key,'0.2.0']],[['console-content',{preventScroll:true}]]]);
 assert.ok(page.show(update('0.3.0')),'a higher version in the same page');
 assert.equal(notice().show(update('0.2.0')),null,'still hidden after a reload');
 assert.ok(notice().show(update('0.2.1','patch')),'a higher version after a reload');
});

test('a browser that blocks its storage shows the notice and hides it until the page loads again',()=>{
 setStorage({getItem(){throw new Error('blocked');},setItem(){throw new Error('blocked');}});
 const page=notice(),tree=page.show(update('0.2.0'));
 assert.ok(tree);
 assert.doesNotThrow(()=>page.button(tree).props.onClick());
 assert.equal(page.show(update('0.2.0')),null);
 assert.ok(notice().show(update('0.2.0')));
 setStorage(storage);
});

test('the console renders the notice once, after the other Owner notices, outside demo mode and in every view',()=>{
 const source=fs.readFileSync('ui/shell/console.tsx','utf8'),main=source.slice(source.indexOf('<main id="console-content"'),source.indexOf('</main>'));
 const emergency=main.indexOf('{!demo&&<EmergencyAlarmNotice'),own=main.indexOf('{!demo&&<PortalUpdateNotice update={data?.portalUpdate}/>}');
 assert.ok(emergency>=0&&own>emergency);
 assert.ok(!main.slice(0,own).includes('{view==='),'not bound to a view');
 assert.equal(source.match(/<PortalUpdateNotice /g).length,1);
});
