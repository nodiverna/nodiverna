'use client';
// Appearance switch: the one place that changes <html data-theme> and
// writes the theme cookie. The account menu (Topbar), the Preferences card of My
// account and the command palette use it. The color scheme switch (./color-scheme) and the language group (./locale)
// sit next to it.
// Two setters: selectTheme is the person's own choice (menu, card, palette) and tells the listeners of
// onThemeSelected, which store it for the account (ui/shell/appearance-account.ts); applyTheme only shows a value
// and writes the cookie, so the console uses it for the value stored for the account and nothing is sent back.
// Texts are message keys (lib/i18n), translated at render time.
import {useSyncExternalStore,type ComponentType} from 'react';
import {Monitor,Moon,Sun} from 'lucide-react';
import {parseTheme,themeCookie,type Theme} from '@/lib/theme';
import {defaultLocale,type Locale} from '@/lib/i18n/locale';
import {translate,type MessageKey} from '@/lib/i18n/translate';
import type {PaletteItem} from '@/ui/shell/command-palette';
import type {Translate} from '@/ui/base/locale';
import type {MenuRadioEntry} from '@/ui/kit/kit';

export const themeHeading:MessageKey='theme.heading';
export const themePaletteGroup:MessageKey='palette.group.actions';
export const themePaletteKeywords='theme darkmode dark light hell dunkel modus augenschonend';
export const themeOptions:readonly {theme:Theme;label:MessageKey;action:MessageKey;Icon:ComponentType<{size?:number}>}[]=[
 {theme:'light',label:'theme.light',action:'theme.paletteLight',Icon:Sun},
 {theme:'dark',label:'theme.dark',action:'theme.paletteDark',Icon:Moon},
 {theme:'system',label:'theme.system',action:'theme.paletteSystem',Icon:Monitor},
];

type ThemeTarget={document:Pick<Document,'documentElement'|'cookie'>;location:Pick<Location,'protocol'>};
const browser=():ThemeTarget=>({document,location});
const listeners=new Set<()=>void>();

/** The theme the page shows now, read from <html data-theme>. */
export function currentTheme(target:Pick<ThemeTarget,'document'>=browser()):Theme{
 return parseTheme(target.document.documentElement.dataset.theme);
}

/** Shows the theme at once and remembers it in the cookie. A blocked cookie only loses persistence. */
export function applyTheme(theme:Theme,target:ThemeTarget=browser()){
 target.document.documentElement.dataset.theme=theme;
 try{target.document.cookie=themeCookie(theme,target.location.protocol==='https:');}catch{/* The theme still applies to this page. */}
 for(const listener of listeners)listener();
}

const subscribe=(listener:()=>void)=>{listeners.add(listener);return ()=>{listeners.delete(listener);};};
const selected=new Set<(theme:Theme)=>void>();

/** Calls listener with each theme the person picks that differs from the one shown. Returns the unsubscribe function. */
export function onThemeSelected(listener:(theme:Theme)=>void):()=>void{
 selected.add(listener);
 return ()=>{selected.delete(listener);};
}

/** The person's own choice: shows it like applyTheme and, if it differs from the theme shown before, tells onThemeSelected. */
export function selectTheme(theme:Theme,target:ThemeTarget=browser()){
 const before=currentTheme(target);
 applyTheme(theme,target);
 if(theme!==before)for(const listener of selected)listener(theme);
}

export function useTheme():[Theme,(theme:Theme)=>void]{
 const theme=useSyncExternalStore(subscribe,()=>currentTheme(),()=>'system' as Theme);
 return [theme,selectTheme];
}

/** The radio group "Appearance" of the account menu (a kit MenuRadioEntry): choosing an item applies it at once. */
export function themeMenuEntry(theme:Theme,setTheme:(theme:Theme)=>void,t:Translate):MenuRadioEntry{
 return {id:'theme',label:t(themeHeading),value:theme,onValueChange:value=>setTheme(parseTheme(value)),items:themeOptions.map(({theme:value,label,Icon})=>({id:value,value,label:t(label),icon:Icon}))};
}

/** Command palette actions with the same effect as the menu group. */
export function themePaletteItems(setTheme:(theme:Theme)=>void=selectTheme,locale:Locale=defaultLocale):PaletteItem[]{
 return themeOptions.map(({theme,action,Icon})=>({id:'action-theme-'+theme,group:translate(locale,themePaletteGroup),label:translate(locale,action),keywords:themePaletteKeywords,Icon,run:()=>setTheme(theme)}));
}
