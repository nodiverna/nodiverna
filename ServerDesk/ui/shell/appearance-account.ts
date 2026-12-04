'use client';
// The appearance and the color scheme follow the account (docs/device-workspace.md, "Appearance and color scheme").
// The browser cookies (lib/theme.ts, lib/color-schemes.ts) stay the copy for the first paint; the console keeps them
// and the account's stored values (account_preferences, PUT /api/account/preferences) in step:
// - A choice of the person (selectTheme, selectScheme: account menu, Preferences card, command palette) shows at once
//   and is sent once as {theme} or {scheme:{light,dark}}. A failed save keeps the choice in this browser and shows
//   account.preferences.themeNotSaved or schemeNotSaved; there is no rollback. The saves of one field go out one
//   after the other, so the last choice is also the last one stored.
// - The first console load applies a stored value that differs from what <html> shows, through applyTheme and
//   applySchemeChoice (cookie included), and sends nothing. Without a stored value and with a cookie, the shown value
//   is stored once for the account; without the cookie the defaults stay and nothing is sent.
// - A later load applies a stored value only when it differs from the previous load and is not one this browser
//   sent itself (a change in another browser). While a save of the field is open, a load changes nothing, so a load
//   that still carries the old value never undoes a newer local choice.
import {toast} from 'sonner';
import {themeCookieName,type Theme} from '@/lib/theme';
import {schemeCookieName,type SchemeChoice} from '@/lib/color-schemes';
import {documentLocale} from '@/lib/i18n/locale';
import {translate,type MessageKey} from '@/lib/i18n/translate';
import {credentialFetch,readApiJson} from '@/ui/base/api';
import {applyTheme,currentTheme,onThemeSelected} from '@/ui/shell/theme';
import {applySchemeChoice,currentSchemeChoice,onSchemeSelected} from '@/ui/shell/color-scheme';

/** The stored appearance of the account as GET /api/console carries it in `preferences`; null: no stored choice. */
export type StoredAppearance={theme:Theme|null;scheme:SchemeChoice|null};
export type AppearanceSave={theme:Theme}|{scheme:SchemeChoice};
export type AccountAppearance={
 /** Sends the person's choices for the account from now on. Returns the function that stops it. */
 connect():()=>void;
 /** Each console data load of the account (`account` = the viewer id; another account starts over). */
 load(account:string,stored:StoredAppearance):void;
};

/** PUT /api/account/preferences with one field. Resolves with the stored preferences. */
export async function saveAccountAppearance(body:AppearanceSave):Promise<StoredAppearance>{
 const response=await credentialFetch('/api/account/preferences',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),cache:'no-store'});
 return readApiJson<StoredAppearance>(response);
}

/** True if the browser holds the cookie `name` (whatever its value). */
export function hasCookie(cookies:string,name:string):boolean{
 return cookies.split(';').some(part=>part.trim().startsWith(name+'='));
}
const browserCookies=()=>{try{return typeof document==='undefined'?'':document.cookie;}catch{return '';}};

type Kind<T>={cookie:string;notSaved:MessageKey;shown:()=>T;apply:(value:T)=>void;same:(a:T,b:T)=>boolean;body:(value:T)=>AppearanceSave};

function field<T>(kind:Kind<T>,save:(body:AppearanceSave)=>Promise<unknown>,notSaved:(key:MessageKey)=>void,cookies:()=>string){
 // previous: the stored value of the last load (undefined before the first); own: the values this browser sent that
 // a load may still carry back; pending: the saves not yet answered.
 let previous:T|null|undefined,own:T[]=[],pending=0,queue:Promise<void>=Promise.resolve();
 const equal=(a:T|null,b:T|null)=>a===null||b===null?a===b:kind.same(a,b);
 const send=(value:T,quiet:boolean)=>{
  own.push(value);pending++;
  queue=queue.then(()=>save(kind.body(value))).then(()=>{},()=>{if(!quiet)notSaved(kind.notSaved);}).finally(()=>{pending--;});
 };
 return {
  selected:(value:T)=>send(value,false),
  reset:()=>{previous=undefined;own=[];},
  load(stored:T|null){
   const first=previous===undefined,unchanged=!first&&equal(stored,previous as T|null);
   previous=stored;
   if(pending>0||unchanged)return;
   if(stored===null){if(first&&hasCookie(cookies(),kind.cookie))send(kind.shown(),true);return;}
   const echo=own.findIndex(value=>kind.same(value,stored));
   if(echo>=0){if(echo===own.length-1)own=[];return;}
   own=[];
   if(!kind.same(stored,kind.shown()))kind.apply(stored);
  },
 };
}

/**
 * The link between this browser's appearance and the account's stored one. The console makes one, connects it while
 * it is mounted and passes every load. Tests pass `save`, `notSaved` and `cookies`.
 */
export function accountAppearance({save=saveAccountAppearance,notSaved=key=>toast.error(translate(documentLocale(),key)),cookies=browserCookies}:{
 save?:(body:AppearanceSave)=>Promise<unknown>;notSaved?:(key:MessageKey)=>void;cookies?:()=>string;
}={}):AccountAppearance{
 const theme=field<Theme>({cookie:themeCookieName,notSaved:'account.preferences.themeNotSaved',shown:()=>currentTheme(),apply:value=>applyTheme(value),
  same:(a,b)=>a===b,body:value=>({theme:value})},save,notSaved,cookies);
 const scheme=field<SchemeChoice>({cookie:schemeCookieName,notSaved:'account.preferences.schemeNotSaved',shown:()=>currentSchemeChoice(),apply:value=>applySchemeChoice(value),
  same:(a,b)=>a.light===b.light&&a.dark===b.dark,body:value=>({scheme:{light:value.light,dark:value.dark}})},save,notSaved,cookies);
 let account:string|undefined;
 return {
  connect(){
   const stopTheme=onThemeSelected(theme.selected),stopScheme=onSchemeSelected(scheme.selected);
   return ()=>{stopTheme();stopScheme();};
  },
  load(next,stored){
   if(next!==account){account=next;theme.reset();scheme.reset();}
   theme.load(stored.theme);
   scheme.load(stored.scheme);
  },
 };
}
