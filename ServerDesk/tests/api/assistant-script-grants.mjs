// The conversation grant of assistant PowerShell scripts (lib/step-up.ts, rule 5;
// lib/server/identity/script-grants.ts) on PostgreSQL through the real route
// app/api/assistant/route.ts: the first script with a proof and a conversation
// id answers a grant (only its SHA-256 is stored, capped by 1 hour and the MFA
// login session, audit mfa step-up); a later script of the same conversation
// runs with the grant and without a proof (audit mfa conversation, the grant
// stays); every mismatch (token, device, conversation, principal, MFA session,
// expiry, idle expiry, ended session) answers MFA_STEP_UP_REQUIRED and writes
// nothing; every other check of the run still refuses first; a refused first
// run writes no grant; a proof wins over a grant and replaces it; a portal
// action ignores both fields; a run without a conversation id answers no grant;
// the real logout path deletes the grant; and every MFA table list that
// deletes proofs also deletes grants.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {readFileSync} from 'node:fs';
import {sql} from '../../runtime/database.mjs';
import {assistantFixture,baseSnapshot,sha} from '../support/assistant-fixture.mjs';
import {insertRow} from '../support/source-database.mjs';
const {assistantCommandKinds}=await import('../../lib/assistant-config.ts');
const {assistantScriptGrantLifetimeMs}=await import('../../lib/step-up.ts');

const f=await assistantFixture();
const {d,assistant,actor,state}=f;
let checks=0;
const check=(actual,expected,label)=>{assert.deepEqual(actual,expected,label);checks++;};
const ok=(value,label)=>{assert.ok(value,label);checks++;};
const code=result=>[result.status,result.body.code,result.body.messageKey];
const stepUpRequired=[403,'MFA_STEP_UP_REQUIRED','apiError.mfa.stepUpRequired'];
const count=async statement=>Number((await d.one(statement)).n);
const allCapabilities=[...assistantCommandKinds,'install-all-updates','assistant-powershell','defender-status','terminal'];
const managedSnapshot=(extra={})=>baseSnapshot({mode:'Management',management:true,agentVersion:'4.17.0',agentCapabilities:allCapabilities,...extra});
const conversationId=()=>'c-'+crypto.randomUUID();
try{
 const {rolePermissions}=f.access;
 // An account with MFA set up: the grant guard reads its MFA anchor (mfa_accounts), as the real proof guard does.
 const enrolled=async(label,permissions)=>{const who=await actor(label,permissions);await insertRow(d,'mfa_accounts',{principal:who.principal,secret_enc:'migrated:authenticator-managed',recovery_hashes:'[]',last_counter:-1,created_at:Date.now(),authenticators_migrated:1});return who;};
 const managed=await f.device({name:'SRV-GRANT',snapshot:managedSnapshot(),management:1});
 const second=await f.device({name:'SRV-GRANT-2',snapshot:managedSnapshot(),management:1});
 const full=await f.device({name:'SRV-GRANT-FULL',snapshot:managedSnapshot(),management:1});
 const touch=()=>d.exec(sql`UPDATE servers SET last_seen=${Date.now()} WHERE last_seen>1`);
 const operator=await enrolled('operator@grants.test',rolePermissions.operator);
 const colleague=await enrolled('colleague@grants.test',rolePermissions.operator);
 const script={type:'powershell',script:'Get-Service Spooler',timeoutSeconds:60};
 const run=async(who,serverId,extra={})=>{await touch();return assistant.run(who,{serverId,command:script,confirm:true,...extra});};
 const jobs=()=>count(sql`SELECT count(*) AS n FROM jobs`);
 const audits=()=>count(sql`SELECT count(*) AS n FROM audit`);
 const grants=()=>d.query(sql`SELECT token_hash,principal,session_hash,server_id,conversation_id,created_at,expires_at FROM assistant_script_grants ORDER BY created_at`);
 const runAudit=async jobId=>JSON.parse((await d.one(sql`SELECT target FROM audit WHERE action='assistant.run' AND target LIKE ${'%'+jobId+'%'}`)).target);
 const session=sha(operator.id+'mfa');

 // ---- The first script: the proof issues the grant ----
 const conversation=conversationId(),before=Date.now(),proof=await f.token(operator);
 const first=await run(operator,managed,{managementToken:proof,conversationId:conversation});
 check(first.status,200,'the first script runs with a proof');
 const grant=first.body.scriptGrant;
 ok(typeof grant?.token==='string'&&/^[a-f0-9]{64}$/.test(grant.token),'the answer carries a random grant token');
 ok(grant.expiresAt<=Date.now()+assistantScriptGrantLifetimeMs&&grant.expiresAt>=before+assistantScriptGrantLifetimeMs,'it ends 1 hour after the first script');
 const sessionRow=await d.one(sql`SELECT expires_at FROM mfa_sessions WHERE token_hash=${session}`);
 ok(grant.expiresAt<=Number(sessionRow.expires_at),'and not after the MFA login session');
 let rows=await grants();
 check(rows.map(row=>[row.token_hash,row.principal,row.session_hash,row.server_id,row.conversation_id,Number(row.expires_at)]),[[sha(grant.token),operator.principal,session,managed,conversation,grant.expiresAt]],'one grant row: the SHA-256 of the token, the principal, the MFA session, the device and the conversation');
 check(await count(sql`SELECT count(*) AS n FROM mfa_management_proofs WHERE token_hash=${proof}`),0,'the proof is consumed with the job');
 check(await runAudit(first.body.id),{kind:'assistant-powershell',jobId:first.body.id,mfa:'step-up'},'assistant.run names the step-up proof');
 const leaks=async token=>count(sql`SELECT (SELECT count(*) FROM jobs WHERE jobs::text LIKE ${'%'+token+'%'})+(SELECT count(*) FROM audit WHERE audit::text LIKE ${'%'+token+'%'})+(SELECT count(*) FROM assistant_script_grants g WHERE g::text LIKE ${'%'+token+'%'}) AS n`);
 check(await leaks(grant.token),0,'the token is in no job, audit or grant column');

 // ---- A later script of the same conversation runs with the grant ----
 const jobsBefore=await jobs();
 const later=await run(operator,managed,{scriptGrant:grant.token,conversationId:conversation});
 check([later.status,'scriptGrant' in later.body,await jobs()],[200,false,jobsBefore+1],'a second script runs with the grant and without a proof; the answer has no new grant');
 check(await runAudit(later.body.id),{kind:'assistant-powershell',jobId:later.body.id,mfa:'conversation'},'assistant.run names the conversation grant');
 check((await grants()).length,1,'the grant is not consumed');
 check((await run(operator,managed,{scriptGrant:grant.token,conversationId:conversation})).status,200,'and admits a third script');

 // ---- A grant that does not match: MFA_STEP_UP_REQUIRED, no job, no audit row ----
 const refusedGrant=async(label,who,serverId,extra)=>{
  const jobCount=await jobs(),auditCount=await audits();
  check(code(await run(who,serverId,extra)),stepUpRequired,`${label}: the step-up error`);
  check([await jobs(),await audits()],[jobCount,auditCount],`${label}: no job and no audit row`);
 };
 await refusedGrant('an unknown token',operator,managed,{scriptGrant:crypto.randomBytes(32).toString('hex'),conversationId:conversation});
 await refusedGrant('a malformed token',operator,managed,{scriptGrant:'not-a-token',conversationId:conversation});
 await refusedGrant('another device',operator,second,{scriptGrant:grant.token,conversationId:conversation});
 await refusedGrant('another conversation',operator,managed,{scriptGrant:grant.token,conversationId:conversationId()});
 await refusedGrant('no conversation id',operator,managed,{scriptGrant:grant.token});
 await refusedGrant('a malformed conversation id',operator,managed,{scriptGrant:grant.token,conversationId:conversation+'/x'});
 await refusedGrant('another principal with the token',colleague,managed,{scriptGrant:grant.token,conversationId:conversation});
 await d.exec(sql`UPDATE assistant_script_grants SET expires_at=${Date.now()-1}`);
 await refusedGrant('an expired grant',operator,managed,{scriptGrant:grant.token,conversationId:conversation});
 await d.exec(sql`UPDATE assistant_script_grants SET expires_at=${grant.expiresAt}`);
 const idle=Number((await d.one(sql`SELECT idle_expires_at FROM mfa_sessions WHERE token_hash=${session}`)).idle_expires_at);
 await d.exec(sql`UPDATE mfa_sessions SET idle_expires_at=${Date.now()-1} WHERE token_hash=${session}`);
 await refusedGrant('an MFA session after its idle expiry',operator,managed,{scriptGrant:grant.token,conversationId:conversation});
 await d.exec(sql`UPDATE mfa_sessions SET idle_expires_at=${idle} WHERE token_hash=${session}`);
 // A new sign-in of the same account: the grant belongs to the earlier MFA session.
 const newSession=sha(operator.id+'mfa-again'),at=Date.now();
 await insertRow(d,'mfa_sessions',{token_hash:newSession,principal:operator.principal,created_at:at,last_activity:at,idle_expires_at:at+86_400_000,expires_at:at+86_400_000});
 state.sessions.set(operator.id,newSession);
 await refusedGrant('another MFA session of the same account',operator,managed,{scriptGrant:grant.token,conversationId:conversation});
 state.sessions.delete(operator.id);
 // The MFA session row ends while a delete of its grant was missed: the guard in the INSERT still refuses.
 const sessionCopy=await d.one(sql`SELECT * FROM mfa_sessions WHERE token_hash=${session}`);
 await d.exec(sql`DELETE FROM mfa_sessions WHERE token_hash=${session}`);
 await refusedGrant('a grant whose MFA session ended',operator,managed,{scriptGrant:grant.token,conversationId:conversation});
 check((await grants()).length,1,'the grant row was left on purpose');
 await insertRow(d,'mfa_sessions',sessionCopy);
 check((await run(operator,managed,{scriptGrant:grant.token,conversationId:conversation})).status,200,'the same grant runs again once its session is back');

 // ---- Every other check of the run still refuses first ----
 const refusedFirst=async(label,extra,expected,serverId=managed)=>{
  const jobCount=await jobs();
  check(code(await run(operator,serverId,{scriptGrant:grant.token,conversationId:conversation,...extra}))[2],expected,`${label} with a live grant: the error of today`);
  check(await jobs(),jobCount,`${label}: no job`);
 };
 await refusedFirst('confirm missing',{confirm:undefined},'apiError.console.confirmServerChange');
 await refusedFirst('an invalid script',{command:{...script,script:'x'.repeat(8001)}},'apiError.console.invalidParameters');
 await d.exec(sql`UPDATE servers SET management=0,snapshot=${JSON.stringify(managedSnapshot({mode:'ReadOnly',management:false}))} WHERE id=${managed}`);
 await refusedFirst('a device in ReadOnly mode',{},'apiError.agent.readOnlyEnableManagement');
 await d.exec(sql`UPDATE servers SET management=1,snapshot=${JSON.stringify(managedSnapshot())} WHERE id=${managed}`);
 const role=await d.one(sql`SELECT role_id FROM role_assignments WHERE principal_id=${operator.id}`);
 await d.exec(sql`UPDATE rbac_roles SET permissions=${JSON.stringify(rolePermissions.operator.filter(right=>right!=='terminal'))} WHERE id=${role.role_id}`);
 await refusedFirst('the terminal permission removed',{},'apiError.access.devicePermissionMissing');
 await d.exec(sql`UPDATE rbac_roles SET permissions=${JSON.stringify(rolePermissions.operator)} WHERE id=${role.role_id}`);
 state.mfaMissing=true;
 await refusedFirst('no live MFA login (requireMfa)',{},'apiError.mfa.loginRequired');
 state.mfaMissing=false;

 // ---- A refused first run with a valid proof writes no grant ----
 const grantRows=async()=>count(sql`SELECT count(*) AS n FROM assistant_script_grants`);
 {
  const rowCount=await grantRows(),kept=await f.token(operator);
  check(code(await run(operator,managed,{confirm:undefined,managementToken:kept,conversationId:conversationId()}))[2],'apiError.console.confirmServerChange','a first script without confirm is refused');
  for(let n=0;n<20;n++)await insertRow(d,'jobs',{id:crypto.randomUUID(),server_id:full,action:'refresh',target:'',state:'pending',created_at:Date.now(),actor:operator.id,parameters:'{}'});
  check(code(await run(operator,full,{managementToken:kept,conversationId:conversationId()}))[2],'apiError.console.queueFull','a first script on a full queue is refused');
  check([await grantRows(),await count(sql`SELECT count(*) AS n FROM mfa_management_proofs WHERE token_hash=${kept}`)],[rowCount,1],'neither writes a grant; the proof stays');
  // The proof's MFA session is idle at the commit: the job and the grant stay unwritten.
  await d.exec(sql`UPDATE mfa_sessions SET idle_expires_at=${Date.now()-1} WHERE token_hash=${session}`);
  const jobCount=await jobs();
  check(code(await run(operator,managed,{managementToken:kept,conversationId:conversationId()})),[403,'MFA_STEP_UP_REQUIRED','apiError.mfa.proofExpired'],'a proof that no longer holds at the commit');
  check([await jobs(),await grantRows()],[jobCount,rowCount],'no job and no grant');
  await d.exec(sql`UPDATE mfa_sessions SET idle_expires_at=${idle} WHERE token_hash=${session}`);
 }

 // ---- A proof wins over a grant sent with it and replaces the grant ----
 {
  const fresh=await f.token(operator),both=await run(operator,managed,{managementToken:fresh,scriptGrant:grant.token,conversationId:conversation});
  check([both.status,typeof both.body.scriptGrant?.token],[200,'string'],'with both fields the proof path runs and answers a new grant');
  check(await count(sql`SELECT count(*) AS n FROM mfa_management_proofs WHERE token_hash=${fresh}`),0,'the proof is consumed');
  check(await runAudit(both.body.id),{kind:'assistant-powershell',jobId:both.body.id,mfa:'step-up'},'assistant.run names the proof');
  rows=(await grants()).filter(row=>row.conversation_id===conversation);
  check(rows.map(row=>row.token_hash),[sha(both.body.scriptGrant.token)],'the new grant replaces the earlier one of the conversation');
  await refusedGrant('the replaced token',operator,managed,{scriptGrant:grant.token,conversationId:conversation});
  check((await run(operator,managed,{scriptGrant:both.body.scriptGrant.token,conversationId:conversation})).status,200,'the new token runs');
  grant.token=both.body.scriptGrant.token;
 }

 // ---- A portal action ignores the grant; a script without a conversation id gets none ----
 {
  const rowsBefore=await grants(),action=await (async()=>{await touch();return assistant.run(operator,{serverId:managed,command:{type:'action',kind:'restart-service',params:{name:'Spooler'}},confirm:true,scriptGrant:grant.token,conversationId:conversation});})();
  check([action.status,Object.keys(action.body)],[200,['id']],'a portal action with scriptGrant runs as without it');
  check(await runAudit(action.body.id),{kind:'restart-service',jobId:action.body.id},'assistant.run of an action keeps {kind,jobId}');
  check(await grants(),rowsBefore,'and touches no grant');
  for(const [label,extra] of [['without a conversation id',{}],['with a malformed conversation id',{conversationId:'conversation-1'}]]){
   const plain=await run(operator,managed,{managementToken:await f.token(operator),...extra});
   check([plain.status,'scriptGrant' in plain.body],[200,false],`a first script ${label} runs and answers no grant`);
  }
  check(await grants(),rowsBefore,'no grant was written for them');
 }

 // ---- The real logout path deletes the grant ----
 {
  const {logoutMfaStatements}=f.load('lib/server/identity/mfa.ts',f.imports);
  const {queries}=await logoutMfaStatements(new Request('https://portal.example.test/api/session',{method:'POST'}),operator,false,session);
  await d.transaction(async tx=>{for(const query of queries)await tx.exec(query);});
  check(await count(sql`SELECT count(*) AS n FROM assistant_script_grants WHERE session_hash=${session}`),0,'logout deletes the grants of its MFA session');
  await insertRow(d,'mfa_sessions',sessionCopy);
  await refusedGrant('a grant after logout',operator,managed,{scriptGrant:grant.token,conversationId:conversation});
 }

 // ---- The grant ends with a shorter MFA login session ----
 {
  const short=await enrolled('short@grants.test',rolePermissions.operator),end=Date.now()+20*60_000;
  await d.exec(sql`UPDATE mfa_sessions SET expires_at=${end} WHERE token_hash=${sha(short.id+'mfa')}`);
  const capped=await run(short,managed,{managementToken:await f.token(short),conversationId:conversationId()});
  check([capped.status,capped.body.scriptGrant?.expiresAt],[200,end],'expiresAt is the end of the MFA login session when it comes first');
 }

 // ---- Every MFA table list that deletes proofs also deletes grants ----
 for(const file of ['lib/server/identity/mfa.ts','lib/server/identity/local-auth.ts','lib/server/identity/access.ts','lib/server/identity/rbac.ts','lib/server/devices/device-group-membership.ts','scripts/selfhost.mjs']){
  const lists=[...readFileSync(file,'utf8').matchAll(/\[[^\[\]]*'mfa_management_proofs'[^\[\]]*\]/g)].map(match=>match[0]);
  ok(lists.length>0&&lists.every(list=>list.includes('assistant_script_grants')),`${file}: every table list with mfa_management_proofs names assistant_script_grants`);
 }
 const mfaSource=readFileSync('lib/server/identity/mfa.ts','utf8'),passkeySource=readFileSync('lib/server/identity/passkeys.ts','utf8');
 check([(mfaSource.match(/DELETE FROM assistant_script_grants WHERE/g)??[]).length,(passkeySource.match(/DELETE FROM assistant_script_grants WHERE/g)??[]).length],[5,2],'mfa.ts: the purge, authenticator add or reset, authenticator delete, MFA disable and recovery renewal; passkeys.ts: passkey add and delete');
 // The docs name the lifetime of lib/step-up.ts.
 const hours=assistantScriptGrantLifetimeMs/3_600_000,hoursText=`${hours} hour`;
 ok(readFileSync('docs/ai-assistant.md','utf8').includes(`not older than ${hoursText}`)&&readFileSync('docs/portal-sessions.md','utf8').includes(`maximum of ${hoursText}`),'docs/ai-assistant.md and docs/portal-sessions.md name the lifetime of assistantScriptGrantLifetimeMs');
}finally{await f.close();}
process.stdout.write(`PASS assistant script grants (${checks} assertions): the first script issues a hashed grant capped by 1 hour and the MFA session; later scripts of the conversation run with it; every mismatch, expiry and ended session is refused without a job; every other check refuses first; refused first runs write no grant; a proof replaces the grant; actions ignore it; logout and every revocation list delete it.\n`);
