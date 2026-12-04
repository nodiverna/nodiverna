// The appearance and color scheme that follow the account (ui/shell/appearance-account.ts) with a stubbed fetch and
// a fake document: one PUT per real choice from the account menu entry, the palette items and the card setter, none
// for the value already shown and none without a connected console (sign-in page); the first load applies stored
// values through the setters and writes the cookies without a PUT; a later load applies only a value that changed
// since the previous load, and a load with the old value never undoes a newer local choice; the adoption of the
// cookie values for an account without stored values, and nothing without the cookies; a failed save keeps the
// choice and toasts the right key; another account starts over; and the console wiring.
import {mock} from '../../support/register.mjs';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const toasts=[];
mock('sonner',{toast:{error:text=>toasts.push(text),success(){},info(){}},Toaster:()=>null});

// The fake browser: <html> with its data attributes and a cookie jar that keeps the last value per name.
const jar=new Map(),written=[];
const html={dataset:{},lang:'en'};
globalThis.document={documentElement:html,get cookie(){return [...jar].map(([name,value])=>`${name}=${value}`).join('; ');},set cookie(line){written.push(line);const [pair]=line.split(';');const at=pair.indexOf('=');jar.set(pair.slice(0,at),pair.slice(at+1));}};
globalThis.location={protocol:'https:'};
// The stubbed fetch: every request is recorded; `reply` answers it (a hold keeps the answer back until released).
const sent=[];
let reply=()=>Response.json({consoleBackground:true,theme:null,scheme:null});
globalThis.fetch=async(url,init)=>{sent.push({url:String(url),method:init.method,body:JSON.parse(init.body)});return reply();};
const settle=()=>new Promise(resolve=>setTimeout(resolve,0));
const puts=()=>sent.splice(0).map(request=>{assert.equal(request.url,'/api/account/preferences');assert.equal(request.method,'PUT');return request.body;});
const show=(theme,light,dark)=>{html.dataset.theme=theme;html.dataset.schemeLight=light;html.dataset.schemeDark=dark;};
const shown=()=>[html.dataset.theme,html.dataset.schemeLight,html.dataset.schemeDark];
const fresh=()=>{jar.clear();written.length=0;sent.length=0;toasts.length=0;reply=()=>Response.json({consoleBackground:true,theme:null,scheme:null});};

const {accountAppearance,hasCookie}=await import('../../../ui/shell/appearance-account.ts');
const theme=await import('../../../ui/shell/theme.tsx');
const scheme=await import('../../../ui/shell/color-scheme.tsx');
const {themeCookie}=await import('../../../lib/theme.ts');
const {schemeCookie}=await import('../../../lib/color-schemes.ts');
const {translate}=await import('../../../lib/i18n/translate.ts');
let checks=0;
const check=(actual,expected,label)=>{assert.deepEqual(actual,expected,label);checks++;};

check([hasCookie('a=1; serverdesk-theme=dark','serverdesk-theme'),hasCookie('serverdesk-theme-x=1','serverdesk-theme'),hasCookie('','serverdesk-scheme')],[true,false,false],'hasCookie finds a cookie by its exact name');

// AC-6 and AC-11: without a connected console (sign-in page) a choice only shows and writes the cookie.
fresh();show('light','brand','brand');
theme.selectTheme('dark');scheme.selectScheme('ember','light');await settle();
check([shown(),puts()],[['dark','ember','brand'],[]],'no console, no PUT');

// AC-6: the setters the account menu, the palette and the Preferences card use; one PUT per real change.
fresh();show('light','brand','brand');
const link=accountAppearance(),stop=link.connect();
link.load('anna',{theme:'light',scheme:{light:'brand',dark:'brand'}});
const t=key=>translate('en',key);
const menu=theme.themeMenuEntry(theme.currentTheme(),theme.selectTheme,t);
menu.onValueChange('dark');await settle();
check(puts(),[{theme:'dark'}],'the account menu entry sends {theme}');
menu.onValueChange('dark');await settle();
check(puts(),[],'the value already shown sends nothing');
theme.themePaletteItems(undefined,'en').find(item=>item.id==='action-theme-system').run();await settle();
check(puts(),[{theme:'system'}],'the palette item (its default setter) sends {theme}');
let cardSetter;
renderToStaticMarkup(React.createElement(()=>{cardSetter=theme.useTheme()[1];return null;}));
check(cardSetter===theme.selectTheme,true,'useTheme (the Preferences card and the account menu) hands out selectTheme');
cardSetter('light');await settle();
check(puts(),[{theme:'light'}],'the card setter sends {theme}');
cardSetter('light');await settle();
check(puts(),[],'the card setter with the shown value sends nothing');
const cardSource=readFileSync('ui/account/account-preferences.tsx','utf8');
check([/setScheme=selectScheme/.test(cardSource),/changeTheme=setTheme\?\?selectTheme/.test(cardSource)],[true,true],'the Preferences card defaults to selectTheme and selectScheme');
scheme.selectScheme('ember','light');await settle();
check(puts(),[{scheme:{light:'ember',dark:'brand'}}],'a scheme choice sends the full choice after chooseScheme');
scheme.schemePaletteItems('dark','en').find(item=>item.id==='action-scheme-prompt-blue').run();await settle();
check(puts(),[{scheme:{light:'ember',dark:'prompt-blue'}}],'the scheme palette item sends the full choice');
scheme.selectScheme('ember','light');await settle();
check(puts(),[],'the scheme already shown sends nothing');
scheme.selectScheme('aurora','dark');await settle();
check(puts(),[{scheme:{light:'aurora',dark:'aurora'}}],'a scheme offered in both modes changes both');
check(toasts,[],'no toast on success');
stop();
theme.selectTheme('dark');await settle();
check(puts(),[],'a disconnected console sends nothing');

// AC-7: the first load applies the stored values through the setters, writes the cookies and sends nothing.
fresh();show('light','brand','brand');
const second=accountAppearance(),stopSecond=second.connect();
second.load('anna',{theme:'dark',scheme:{light:'aurora',dark:'inkberry'}});await settle();
check(shown(),['dark','aurora','inkberry'],'the stored values show');
check(written,[themeCookie('dark',true),schemeCookie({light:'aurora',dark:'inkberry'},true)],'and are written to the cookies for the next first paint');
check(puts(),[],'applying a stored value sends no PUT');

// AC-8: an unchanged stored value never overwrites a newer local choice; a changed one (another browser) applies.
written.length=0;
second.load('anna',{theme:'dark',scheme:{light:'aurora',dark:'inkberry'}});
check([shown(),written],[['dark','aurora','inkberry'],[]],'an unchanged refresh changes nothing');
let release;
reply=()=>new Promise(resolve=>{release=()=>resolve(Response.json({consoleBackground:true,theme:'light',scheme:{light:'aurora',dark:'inkberry'}}));});
theme.selectTheme('light');await settle();
check(puts(),[{theme:'light'}],'the local choice is being saved');
second.load('anna',{theme:'dark',scheme:{light:'aurora',dark:'inkberry'}});
check(shown()[0],'light','a refresh with the old value while the save runs keeps the local choice');
second.load('anna',{theme:'system',scheme:{light:'aurora',dark:'inkberry'}});
check(shown()[0],'light','while the save runs, even a changed value waits: the save is the newer choice');
release();await settle();
second.load('anna',{theme:'system',scheme:{light:'aurora',dark:'inkberry'}});
check(shown()[0],'light','a later refresh that still carries the value from before the save keeps the local choice');
second.load('anna',{theme:'light',scheme:{light:'aurora',dark:'inkberry'}});
check(shown()[0],'light','the refresh with the saved value');
second.load('anna',{theme:'dark',scheme:{light:'ember',dark:'prompt-blue'}});await settle();
check([shown(),puts()],[['dark','ember','prompt-blue'],[]],'a value changed in another browser applies, without a PUT');
// Two quick choices: the saves go out one after the other, and the echo of the first does not undo the second.
reply=()=>Response.json({consoleBackground:true,theme:null,scheme:null});
theme.selectTheme('light');theme.selectTheme('system');
second.load('anna',{theme:'light',scheme:{light:'ember',dark:'prompt-blue'}});
await settle();await settle();
check([puts(),shown()[0]],[[{theme:'light'},{theme:'system'}],'system'],'two choices, two PUTs in order, the last one stays');
second.load('anna',{theme:'light',scheme:{light:'ember',dark:'prompt-blue'}});
check(shown()[0],'system','the echo of the first choice does not undo the second');
second.load('anna',{theme:'system',scheme:{light:'ember',dark:'prompt-blue'}});
second.load('anna',{theme:'dark',scheme:{light:'ember',dark:'prompt-blue'}});
check(shown()[0],'dark','after both echoes, another browser applies again');

// AC-11: another account on the same browser starts over: its first load applies its own values.
written.length=0;
second.load('ben',{theme:'dark',scheme:{light:'brand',dark:'brand'}});
check(shown(),['dark','brand','brand'],'another account gets its own stored scheme on its first load');
stopSecond();

// AC-9: adoption of the cookies for an account without stored values, once; without the cookies nothing is sent.
fresh();show('dark','ember','prompt-blue');
jar.set('serverdesk-theme','dark');jar.set('serverdesk-scheme','ember.prompt-blue');
const third=accountAppearance(),stopThird=third.connect();
third.load('carla',{theme:null,scheme:null});await settle();
check(puts(),[{theme:'dark'},{scheme:{light:'ember',dark:'prompt-blue'}}],'the shown theme and scheme are stored once');
third.load('carla',{theme:null,scheme:null});await settle();
check(puts(),[],'a refresh without stored values does not send again');
stopThird();
fresh();show('dark','ember','prompt-blue');
jar.set('serverdesk-theme','dark');
reply=()=>Response.json({code:'X'},{status:503});
const failing=accountAppearance(),stopFailing=failing.connect();
failing.load('dora',{theme:null,scheme:null});await settle();
check([puts(),toasts],[[{theme:'dark'}],[]],'only the cookie that exists is adopted; a failed adoption stays silent');
stopFailing();
fresh();show('system','brand','brand');
const fourth=accountAppearance(),stopFourth=fourth.connect();
fourth.load('emil',{theme:null,scheme:null});await settle();
check([puts(),written,shown()],[[],[],['system','brand','brand']],'without cookies nothing is sent and the defaults stay');
stopFourth();

// AC-10: a failed save keeps the new value and its cookie and toasts the key of the field. No rollback.
fresh();show('light','brand','brand');
reply=()=>Response.json({code:'X',messageKey:'apiError.request.invalid'},{status:500});
const fifth=accountAppearance();fifth.connect();
fifth.load('finn',{theme:'light',scheme:{light:'brand',dark:'brand'}});
theme.selectTheme('dark');await settle();
check([shown()[0],jar.get('serverdesk-theme'),toasts.splice(0)],['dark','dark',[translate('en','account.preferences.themeNotSaved')]],'the theme stays with its cookie and toasts themeNotSaved');
scheme.selectScheme('cyber-teal','dark');await settle();
check([shown(),jar.get('serverdesk-scheme'),toasts.splice(0)],[['dark','cyber-teal','cyber-teal'],'cyber-teal.cyber-teal',[translate('en','account.preferences.schemeNotSaved')]],'the scheme stays with its cookie and toasts schemeNotSaved');
fifth.load('finn',{theme:'light',scheme:{light:'brand',dark:'brand'}});
check(shown(),['dark','cyber-teal','cyber-teal'],'the next refresh with the old stored values keeps them');
check(puts().length,2,'one PUT each');

// The console: one link per mount, connected while mounted, fed with every load; the palette uses the choice setters.
const consoleSource=readFileSync('ui/shell/console.tsx','utf8');
check([
 /const \[appearance\]=useState\(\(\)=>accountAppearance\(\)\);/.test(consoleSource),
 /useEffect\(\(\)=>appearance\.connect\(\),\[appearance\]\);/.test(consoleSource),
 /appearance\.load\(loadedAccount,\{theme:loadedAppearance\.theme\?\?null,scheme:loadedAppearance\.scheme\?\?null\}\)/.test(consoleSource),
 /\.\.\.themePaletteItems\(selectTheme,locale\)/.test(consoleSource),
 /\.\.\.schemePaletteItems\(effectiveMode\(currentTheme\(\)\),locale,undefined,/.test(consoleSource),
],[true,true,true,true,true],'the console wiring');
// AC-12: density, language and start page never reach the server.
for(const file of ['ui/shell/density.tsx','ui/base/locale.tsx','ui/shell/start-page.tsx'])check(/account\/preferences|onThemeSelected|onSchemeSelected/.test(readFileSync(file,'utf8')),false,`${file} stays per browser`);

console.log(`PASS appearance account (${checks} checks): choices sent once, stored values applied without a PUT, refresh races, adoption, failures and the console wiring.`);
