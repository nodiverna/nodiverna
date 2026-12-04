// The conversation grants of assistant PowerShell scripts in the browser
// (lib/step-up.ts, rule 5; docs/ai-assistant.md, "Run a command"). The first
// script of a conversation confirms MFA, and its answer carries a grant; later
// scripts of the same conversation on the same device send it instead of a new
// proof. The grants live in this page's memory only, never in sessionStorage,
// localStorage or the stored conversations, so a reload starts without one.
// Pure: no React, no network.
import type {AssistantScriptGrant} from '@/lib/assistant-config';

export type ScriptGrantStore={
 /** The grant of this conversation on this device while it has not expired, else undefined (an expired one is dropped). */
 get:(conversationId:string,serverId:string,now:number)=>AssistantScriptGrant|undefined;
 /** Keeps the grant of a first script for its conversation; it replaces an earlier one. */
 keep:(conversationId:string,serverId:string,grant:AssistantScriptGrant)=>void;
 /** Drops the grant of a conversation, for example after the server refused it. */
 drop:(conversationId:string,serverId:string)=>void;
};
const keyOf=(conversationId:string,serverId:string)=>`${serverId}\u0000${conversationId}`;

/** A store of conversation grants in memory, keyed by device and conversation. */
export function scriptGrantStore():ScriptGrantStore{
 const grants=new Map<string,AssistantScriptGrant>();
 return {
  get:(conversationId,serverId,now)=>{
   const key=keyOf(conversationId,serverId),grant=grants.get(key);
   if(grant&&grant.expiresAt<=now){grants.delete(key);return undefined;}
   return grant;
  },
  keep:(conversationId,serverId,grant)=>{grants.set(keyOf(conversationId,serverId),{token:grant.token,expiresAt:grant.expiresAt});},
  drop:(conversationId,serverId)=>{grants.delete(keyOf(conversationId,serverId));},
 };
}

/** The grants of this page life: every assistant panel of the console shares them. */
export const assistantScriptGrants=scriptGrantStore();
