import type {Viewer} from '../types';
import {dashboardLayoutText,storedDashboardLayout,type DashboardLayout} from '../dashboard-layout';
import {themes,type Theme} from '../theme';
import {defaultScheme,isOffered,schemeModes,type SchemeChoice} from '../color-schemes';
import {HttpError,now} from './context';
import {db,sql} from './db';

// The display preferences that follow an account to every browser
// (docs/branding.md, "Console background"; docs/device-workspace.md, "Appearance and color scheme"): whether the
// console shows the portal background, the appearance (theme) and the color scheme, and the account's own Dashboard
// layout (docs/dashboard.md). All SQL of account_preferences is here. An account reads and writes only its own row
// (viewer.userId); a missing row means the defaults, and a NULL theme or scheme means no stored choice (the browser
// cookie applies). A personal display preference has no audit row and no MFA step-up (lib/step-up.ts).

export type AccountPreferences={consoleBackground:boolean;theme:Theme|null;scheme:SchemeChoice|null};
/** The fields of PUT /api/account/preferences: at least one, each optional. */
export type AccountPreferencesInput={consoleBackground?:boolean;theme?:Theme;scheme?:SchemeChoice};
export const defaultAccountPreferences:AccountPreferences={consoleBackground:true,theme:null,scheme:null};

const ownId=(viewer:Viewer)=>{if(!viewer.userId)throw new HttpError('apiError.auth.loginRequired');return viewer.userId;};
type Row={console_background:boolean;theme:string|null;scheme_light:string|null;scheme_dark:string|null};

/** A stored scheme id that is not offered in its mode (a removed scheme) reads as the default, like parseSchemeChoice. */
const storedScheme=(light:string|null,dark:string|null):SchemeChoice|null=>light===null||dark===null?null
 :{light:isOffered(light,'light')?light:defaultScheme,dark:isOffered(dark,'dark')?dark:defaultScheme};

/** The preferences of the viewer; the defaults without a row. */
export async function accountPreferences(viewer:Viewer):Promise<AccountPreferences>{
 if(!viewer.userId)return {...defaultAccountPreferences};
 const row=await db().one<Row>(sql`SELECT console_background,theme,scheme_light,scheme_dark FROM account_preferences WHERE user_id=${viewer.userId}`);
 if(!row)return {...defaultAccountPreferences};
 return {consoleBackground:row.console_background!==false,theme:(themes as readonly unknown[]).includes(row.theme)?row.theme as Theme:null,scheme:storedScheme(row.scheme_light,row.scheme_dark)};
}

const isPlain=(value:unknown):value is Record<string,unknown>=>typeof value==='object'&&value!==null&&!Array.isArray(value);

/**
 * Reads the body of PUT /api/account/preferences: a non-empty object with any of consoleBackground (boolean), theme
 * (light, dark or system) and scheme ({light, dark}, each an id offered in that mode). Anything else, also an unknown
 * key, is apiError.request.invalid.
 */
export function preferencesInput(input:Record<string,unknown>):AccountPreferencesInput{
 const invalid=()=>new HttpError('apiError.request.invalid');
 const keys=Object.keys(input);
 if(!keys.length||keys.some(key=>key!=='consoleBackground'&&key!=='theme'&&key!=='scheme'))throw invalid();
 const next:AccountPreferencesInput={};
 if('consoleBackground' in input){if(typeof input.consoleBackground!=='boolean')throw invalid();next.consoleBackground=input.consoleBackground;}
 if('theme' in input){if(!(themes as readonly unknown[]).includes(input.theme))throw invalid();next.theme=input.theme as Theme;}
 if('scheme' in input){
  const scheme=input.scheme;
  if(!isPlain(scheme)||Object.keys(scheme).length!==2||!schemeModes.every(mode=>isOffered(scheme[mode],mode)))throw invalid();
  next.scheme={light:scheme.light as SchemeChoice['light'],dark:scheme.dark as SchemeChoice['dark']};
 }
 return next;
}

/** Upserts the given fields into the row of the viewer; every other column of the row stays. Answers the stored preferences. */
export async function saveAccountPreferences(viewer:Viewer,next:AccountPreferencesInput):Promise<AccountPreferences>{
 const userId=ownId(viewer);
 const background=next.consoleBackground??null,theme=next.theme??null,light=next.scheme?.light??null,dark=next.scheme?.dark??null;
 await db().exec(sql`INSERT INTO account_preferences(user_id,console_background,theme,scheme_light,scheme_dark,updated_at)
  VALUES (${userId},COALESCE(${background}::boolean,true),${theme}::text,${light}::text,${dark}::text,${now()}::bigint)
  ON CONFLICT (user_id) DO UPDATE SET console_background=COALESCE(${background}::boolean,account_preferences.console_background),
   theme=COALESCE(${theme}::text,account_preferences.theme),scheme_light=COALESCE(${light}::text,account_preferences.scheme_light),
   scheme_dark=COALESCE(${dark}::text,account_preferences.scheme_dark),updated_at=excluded.updated_at`);
 return accountPreferences(viewer);
}

/** The viewer's own Dashboard layout (lib/dashboard-layout.ts, the lenient reader); null without one: the account follows the default layout. */
export async function accountDashboardLayout(viewer:Viewer):Promise<DashboardLayout|null>{
 if(!viewer.userId)return null;
 const row=await db().one<{dashboard_layout:string|null}>(sql`SELECT dashboard_layout FROM account_preferences WHERE user_id=${viewer.userId}`);
 return storedDashboardLayout(row?.dashboard_layout);
}

/** Stores the viewer's own Dashboard layout, or clears it with null. The other columns of the row stay. */
export async function saveAccountDashboardLayout(viewer:Viewer,layout:DashboardLayout|null):Promise<void>{
 const userId=ownId(viewer);
 await db().exec(sql`INSERT INTO account_preferences(user_id,dashboard_layout,updated_at) VALUES (${userId},${layout?dashboardLayoutText(layout):null}::text,${now()}::bigint)
  ON CONFLICT (user_id) DO UPDATE SET dashboard_layout=excluded.dashboard_layout,updated_at=excluded.updated_at`);
}
