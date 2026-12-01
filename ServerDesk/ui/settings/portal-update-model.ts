// The pure rules of Settings → Portal update (ui/settings/portal-update-page.tsx): the look of each state, the version
// line, the latest version and the update commands of each kind of installation.
import type {PortalUpdateView} from '@/lib/server/portal-update';
import type {MessageKey} from '@/lib/i18n/translate';
import {docsBase} from '@/ui/base/docs-base';

/** Whether a check waits or runs: Check now waits, and the page asks again every 5 s. */
export const portalCheckWorking=(view:Pick<PortalUpdateView,'check'>|null)=>view?.check.state==='queued'||view?.check.state==='running';

/** The highest known version, or null when no check has found it. */
export function latestPortalVersion({state,releases,installed}:Pick<PortalUpdateView,'state'|'releases'|'installed'>):string|null{
 return state==='unknown'?null:releases[0]?.version??installed?.version??null;
}

/** The kinds that have their own update steps. An unknown installation chooses between the two Compose kinds. */
export type UpdateKind='quickstart'|'compose'|'azure';
export type ComposeKind=Exclude<UpdateKind,'azure'>;
export const composeKinds:readonly {id:ComposeKind;label:MessageKey}[]=[{id:'quickstart',label:'portalUpdate.steps.quickstart'},{id:'compose',label:'portalUpdate.steps.compose'}];

type UpdateStep={id:string;title:MessageKey;command:string;note?:MessageKey};
const compose='docker compose --env-file .env.runtime';
/** The steps to `version`, in their order. */
export function updateSteps(kind:UpdateKind,version:string):UpdateStep[]{
 switch(kind){
  case 'quickstart':return [
   {id:'pull',title:'portalUpdate.steps.pull',command:'docker compose pull'},
   {id:'start',title:'portalUpdate.steps.start',command:'docker compose up -d',note:'portalUpdate.steps.autoMigrate'},
  ];
  case 'compose':return [
   {id:'pull',title:'portalUpdate.steps.pull',command:`${compose} pull`},
   {id:'migrate',title:'portalUpdate.steps.migrate',command:`${compose} run --rm app node scripts/selfhost.mjs migrate`,note:'portalUpdate.steps.migrateNote'},
   {id:'start',title:'portalUpdate.steps.start',command:`${compose} up -d`},
  ];
  case 'azure':return [
   {id:'rollout',title:'portalUpdate.steps.rollout',command:`node deploy/azure.mjs --resource-group <group> --app <app> --image ghcr.io/nodiverna/nodiverna:${version} --migration-job <job>`},
  ];
 }
}
const guideSections:Readonly<Record<UpdateKind,string>>={quickstart:'quick-start-file',compose:'run-with-docker-compose',azure:'azure-container-apps'};
/** The section of the guide for a kind. */
export const updateGuideUrl=(kind:UpdateKind)=>`${docsBase}docs/self-hosting.md#${guideSections[kind]}`;

type Storage=Pick<globalThis.Storage,'getItem'|'setItem'>;
const browser=():Storage=>localStorage;
export const updateKindKey='serverdesk.portalUpdate.kind';
/** The kind this browser chose last; a missing, unknown or unreadable value is the quick start. */
export function readComposeKind(storage:()=>Storage=browser):ComposeKind{
 try{return storage().getItem(updateKindKey)==='compose'?'compose':'quickstart';}catch{return 'quickstart';}
}
/** A blocked storage only loses the choice after a reload. */
export function saveComposeKind(kind:ComposeKind,storage:()=>Storage=browser){
 try{storage().setItem(updateKindKey,kind);}catch{/* The choice stays for this page. */}
}
