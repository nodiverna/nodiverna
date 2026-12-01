'use client';
import {useState} from 'react';
import {ArrowUpCircle,X} from 'lucide-react';
import type {ConsoleData} from '@/lib/types';
import {consoleRouteHash} from '@/lib/console-route';
import {IconBtn,Notice} from '@/ui/kit/kit';
import {useT} from '@/ui/base/locale';

// Owner notice about a new stable portal version: the console data carries
// portalUpdate only for global Owners (lib/server/portal-releases.ts). An
// update is information, not a fault, so this notice can be hidden. The browser
// remembers the hidden version, and another version shows the notice again.
export const portalUpdatePageHash=consoleRouteHash({view:'settings',page:'portal-update'});
export const hiddenPortalUpdateKey='serverdesk.portalUpdate.hidden';

function readHidden():string|null{
 try{return localStorage.getItem(hiddenPortalUpdateKey);}catch{return null;}
}

export default function PortalUpdateNotice({update}:{update:ConsoleData['portalUpdate']}){
 const t=useT(),[hidden,setHidden]=useState<string|null>(readHidden);
 if(!update||hidden===update.version)return null;
 const hide=()=>{
  setHidden(update.version);
  try{localStorage.setItem(hiddenPortalUpdateKey,update.version);}catch{/* Hidden until the page loads again. */}
  // The button goes away with the notice: the focus moves to the content below it.
  document.getElementById('console-content')?.focus({preventScroll:true});
 };
 return <Notice tone="info" icon={ArrowUpCircle} action={<div className="sdx-notice-actions">
  {/* A link styled like Btn size="sm" variant="ghost", which only renders buttons. */}
  <a className="sdx-btn sdx-btn-ghost sdx-btn-sm" href={portalUpdatePageHash}><span>{t('portalUpdate.notice.open')}</span></a>
  <IconBtn icon={X} label={t('portalUpdate.notice.hide')} onClick={hide}/>
 </div>}>{t('portalUpdate.notice',{version:update.version})}</Notice>;
}
