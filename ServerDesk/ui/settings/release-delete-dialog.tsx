'use client';
// The question before an imported release is deleted, with the MFA dialog of its request (useReleaseDelete). It stays
// open and shows the running request until the server answers; the MFA dialog opens above it.
import type {MessageKey} from '@/lib/i18n/translate';
import {useT} from '@/ui/base/locale';
import {ConfirmDialog} from '@/ui/kit/confirm-dialog';
import {MfaStepUp} from '@/ui/session/mfa-step-up';
import type {ReleaseDeleteFlow} from '@/ui/settings/use-release-delete';

export function ReleaseDeleteDialog({flow,body,closeFocusTo}:{flow:ReleaseDeleteFlow;
 /** What a delete does, and how to import the release again from this page. */
 body:Extract<MessageKey,'releases.delete.body'|'extensions.releases.deleteBody'>;
 /** Takes the focus on close when the row is gone (useKeptFocus). */
 closeFocusTo:()=>HTMLElement|null}){
 const t=useT(),{asking}=flow;
 return <>
  <ConfirmDialog open={!!asking} onOpenChange={open=>{if(!open)flow.cancel();}} tone="danger" title={t('releases.delete.title',{version:asking?.label??''})}
   lines={asking?.lines} body={t(body)} confirmLabel={t('releases.delete.confirm')} busy={flow.sending} onConfirm={()=>void flow.confirm()} closeFocusTo={closeFocusTo}/>
  <MfaStepUp {...flow.dialog}/>
 </>;
}
