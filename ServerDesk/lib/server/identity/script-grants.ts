// The conversation grant of the device assistant (lib/step-up.ts, rule 5;
// docs/ai-assistant.md, "Run a command"). The fresh step-up proof of the first
// PowerShell script of a conversation also writes one grant, in the same
// transaction as the job: the SHA-256 of a random token, bound to the
// principal, the MFA login session, the device and the browser's conversation
// id, for at most assistantScriptGrantLifetimeMs and never past the end of the
// MFA login session. A later script of the same conversation sends the token
// instead of a new proof; its guard is part of the job's INSERT, like a proof,
// and the grant is not consumed. The token leaves the server once, in the
// answer of the first script; no row, audit entry or log holds it.
// Every place that ends MFA sessions or proofs of a principal or session also
// deletes its grants (the table lists in mfa.ts, local-auth.ts, access.ts,
// rbac.ts, passkeys.ts and device-group-membership.ts); the guard below still
// refuses a grant whose MFA session is gone, if a delete was ever missed.
import {hash,HttpError,now,random} from '../context';
import {dbNow,sql,type Sql} from '../db';
import {mfaAnchorSql,principal} from './access';
import {mfaSessionHash} from './mfa';
import {assistantScriptGrantLifetimeMs} from '../../step-up';
import {validAssistantConversationId,type AssistantScriptGrant} from '../../assistant-config';
import type {Viewer} from '../../types';

/** A grant that the first script issues: the token for the answer and the statements that commit with the job. */
export type ScriptGrantIssue={token:string;statements:Sql[]};
/**
 * The statements that write the grant of a first script, guarded by its job
 * row: they run in the job's transaction after the INSERT and write nothing
 * when the job was not written. A new grant replaces the earlier one of the
 * same principal, MFA session, device and conversation. The last statement
 * returns expires_at (scriptGrantAnswer).
 */
export async function scriptGrantIssue({key,sessionHash,serverId,conversationId,jobId}:{key:string;sessionHash:string;serverId:string;conversationId:string;jobId:string}):Promise<ScriptGrantIssue>{
 const token=random(),tokenHash=await hash(token),time=now(),written=sql`EXISTS (SELECT 1 FROM jobs WHERE id=${jobId})`;
 return {token,statements:[
  sql`DELETE FROM assistant_script_grants WHERE expires_at<=${time} AND ${written}`,
  sql`INSERT INTO assistant_script_grants (token_hash,principal,session_hash,server_id,conversation_id,created_at,expires_at) SELECT ${tokenHash}::text,${key}::text,${sessionHash}::text,${serverId}::text,${conversationId}::text,${time}::bigint,LEAST(${time+assistantScriptGrantLifetimeMs}::bigint,grant_session.expires_at) FROM mfa_sessions grant_session WHERE grant_session.token_hash=${sessionHash} AND grant_session.principal=${key} AND ${written} ON CONFLICT (principal,session_hash,server_id,conversation_id) DO UPDATE SET token_hash=excluded.token_hash,created_at=excluded.created_at,expires_at=excluded.expires_at RETURNING expires_at`,
 ]};
}
/** The answer field of a written grant, from the result rows of its INSERT; undefined when no grant was written. */
export function scriptGrantAnswer(token:string,rows:readonly Record<string,unknown>[]|undefined):AssistantScriptGrant|undefined{
 const expiresAt=Number(rows?.[0]?.expires_at);
 return Number.isFinite(expiresAt)&&expiresAt>0?{token,expiresAt}:undefined;
}
/**
 * The admission of a later script by a grant: the guard that the job's INSERT
 * carries. It holds while the grant matches the token, the viewer, the
 * request's MFA session, the device and the conversation, has not expired, and
 * its MFA login session is live (idle and absolute expiry) with its MFA anchor,
 * and the request's primary session holds. A malformed token or conversation
 * id answers the step-up error, as an unknown grant does at the commit.
 */
export async function scriptGrantAdmission(request:Request,v:Viewer,{token,serverId,conversationId}:{token:unknown;serverId:string;conversationId:unknown}):Promise<Sql>{
 if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token)||!validAssistantConversationId(conversationId))throw new HttpError('apiError.mfa.stepUpRequired');
 const sessionHash=await mfaSessionHash(request,v),key=principal(v),tokenHash=await hash(token),time=now();
 // local-auth imports the identity modules, so it is loaded lazily, as in rbac.ts.
 const {primaryGuard}=await import('./local-auth'),primary=await primaryGuard(request,v);
 return sql`(${primary}) AND EXISTS (SELECT 1 FROM assistant_script_grants live_grant JOIN mfa_sessions grant_session ON grant_session.token_hash=live_grant.session_hash AND grant_session.principal=live_grant.principal WHERE live_grant.token_hash=${tokenHash} AND live_grant.principal=${key} AND live_grant.session_hash=${sessionHash} AND live_grant.server_id=${serverId} AND live_grant.conversation_id=${conversationId} AND live_grant.expires_at>${time} AND grant_session.idle_expires_at>${time} AND grant_session.expires_at>${time} AND LEAST(live_grant.expires_at,grant_session.idle_expires_at,grant_session.expires_at)>${dbNow} AND ${mfaAnchorSql(sql`live_grant.principal`)})`;
}
