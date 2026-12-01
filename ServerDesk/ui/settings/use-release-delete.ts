'use client';
// The one delete flow of imported releases, for the release source card and the table of Agent releases and for the
// Extensions page: the row menu entry with its blocked reason, the question (ReleaseDeleteDialog) and the request
// through useStepUp. The kind picks the endpoint. Nothing leaves the page before the server confirms; a failure loads
// the data again too, so a changed blocked reason shows.
import {useEffect,useRef,useState} from 'react';
import {toast} from 'sonner';
import {Trash2} from 'lucide-react';
import type {DeleteBlocked,ReleaseKind} from '@/lib/server/agent/release-deletion';
import type {MessageKey} from '@/lib/i18n/translate';
import {api} from '@/ui/base/api';
import {useLocale,useT,type Translate} from '@/ui/base/locale';
import type {ConfirmLine} from '@/ui/kit/confirm-dialog';
import type {MenuEntry} from '@/ui/kit/kit';
import {useStepUp} from '@/ui/session/step-up-retry';

export type ReleaseDeletion={kind:ReleaseKind;releaseId:string;
 /** The release in the question and the toast: "4.12.0", "DHCP extension 1.1.0" or a tag. */
 label:string;lines?:ConfirmLine[]};
type DeletePayload={kind:ReleaseKind;action:'delete';releaseId:string;confirm:true};
export const releaseDeleteEndpoints={agent:'/api/releases',plugin:'/api/plugins'} as const satisfies Record<ReleaseKind,string>;
const blockedKeys:Record<ReleaseKind,Record<NonNullable<DeleteBlocked>,MessageKey>>={
 agent:{latest:'releases.deleteLatestBlocked',inUse:'releases.deleteInUse'},
 plugin:{latest:'extensions.releases.deleteLatestBlocked',inUse:'extensions.releases.deleteInUse'},
};

/** Why Delete cannot run: the rule the server reports for the release, else another request of the page. */
export function deleteBlockedReason(kind:ReleaseKind,deleteBlocked:DeleteBlocked|undefined,busy:boolean,t:Translate):string|undefined{
 return deleteBlocked?t(blockedKeys[kind][deleteBlocked]):busy?t('kit.busy'):undefined;
}
/** The danger entry "Delete…" of a release row menu. */
export function deleteMenuEntry({kind,deleteBlocked,busy,t,onDelete}:{kind:ReleaseKind;deleteBlocked:DeleteBlocked|undefined;busy:boolean;t:Translate;onDelete:()=>void}):MenuEntry{
 return {id:'delete',label:t('releases.menu.delete'),icon:Trash2,danger:true,blocked:deleteBlockedReason(kind,deleteBlocked,busy,t),onSelect:onDelete};
}

export function useReleaseDelete({reload,onDeleted}:{reload:()=>void;
 /** The server deleted the release: close what shows its details. */
 onDeleted:(releaseId:string)=>void}){
 const t=useT(),[locale]=useLocale();
 const [asking,setAsking]=useState<ReleaseDeletion|null>(null),running=useRef(false),alive=useRef(true);
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
 const stepUp=useStepUp<DeletePayload,unknown>({locale,needsStepUp:()=>false,send:({kind,...payload})=>api(releaseDeleteEndpoints[kind],payload)});
 const confirm=async()=>{
  if(!asking||running.current)return;
  running.current=true;
  const done=await stepUp.run({kind:asking.kind,action:'delete',releaseId:asking.releaseId,confirm:true});
  running.current=false;
  if(!alive.current)return;
  setAsking(null);
  if(done!==null){toast.success(t('releases.deleted.toast',{version:asking.label}));onDeleted(asking.releaseId);}
  reload();
 };
 return {
  asking,ask:setAsking,confirm,
  /** Cancel and Esc send nothing; once the request is out, the question stays until the answer. */
  cancel:()=>{if(!running.current)setAsking(null);},
  busy:stepUp.busy,sending:stepUp.sending,dialog:stepUp.dialog,
 };
}
export type ReleaseDeleteFlow=ReturnType<typeof useReleaseDelete>;
