// The page Settings → Portal update on the server: the real route app/api/portal-update/route.ts with
// lib/server/portal-update.ts, portal-releases.ts, agent/release-source.ts, the policy and the MFA sessions on an
// isolated PostgreSQL test database. Covered: the Owner right, the answer for each state and each kind of installation,
// the state rules, Check now (same-origin, Owner right, live MFA session, one request and one audit row, nothing while a
// check waits or runs), and portalUpdate in GET /api/console, only for Owners and only while a newer version is stored.
import {HttpError as realHttpError} from '../support/http-error.mjs';
import {serverText} from '../support/server-text.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test,{after} from 'node:test';
import {sql} from '../../runtime/database.mjs';
import {sessionHeaders} from '../support/session-cookies.mjs';
import {insertRow,sourceActor,sourceDatabase,sourceLoader} from '../support/source-database.mjs';

const d=await sourceDatabase();
after(()=>d.close());
const origin='https://portal-update.test',time=Date.now(),HttpError=realHttpError;
const token=()=>crypto.randomBytes(32).toString('hex'),sha=value=>crypto.createHash('sha256').update(value).digest('hex');
const before=Object.fromEntries(['SERVERDESK_VERSION','SERVERDESK_INSTALL_KIND','CONTAINER_APP_NAME'].map(name=>[name,process.env[name]]));
after(()=>{for(const [name,value] of Object.entries(before))if(value===undefined)delete process.env[name];else process.env[name]=value;});
/** Sets the environment of the portal; a missing name is not set. */
function portal({version,kind,app}={}){
 for(const [name,value] of [['SERVERDESK_VERSION',version],['SERVERDESK_INSTALL_KIND',kind],['CONTAINER_APP_NAME',app]])if(value===undefined)delete process.env[name];else process.env[name]=value;
}

let current=null;
const server={
 config:key=>key==='SESSION_SECRET'?'s'.repeat(64):key==='SITE_ORIGIN'?origin:'',now:()=>Date.now(),random:token,hash:async value=>sha(value),HttpError,
 guid:value=>typeof value==='string'&&/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value),body:request=>request.json(),
 sameOrigin:request=>{if(request.headers.get('origin')!==origin)throw new HttpError('apiError.request.invalidOrigin');},
 requireViewer:async()=>{if(!current)throw new HttpError('apiError.auth.loginRequired');return current;},requireAuthIdentity:async()=>current,log:async()=>{throw new Error('log() must not be used by this route');},
 failure:error=>{if(!(error instanceof HttpError))throw error;return Response.json({messageKey:error.messageKey,code:error.code},{status:error.status});},
};
const imports={'../context':server,'./context':server,'../../context':server,'@/lib/server/context':server,'cloudflare:workers':{env:{}},
 '@simplewebauthn/server':{generateRegistrationOptions:async()=>({}),verifyRegistrationResponse:async()=>({verified:false}),generateAuthenticationOptions:async()=>({}),verifyAuthenticationResponse:async()=>({verified:false})}};
const load=sourceLoader(),api=load('app/api/portal-update/route.ts',imports),{portalInstallKind}=load('lib/server/portal-update.ts',imports);

async function account(label,permissions){
 const {actor}=await sourceActor(d,label,permissions);actor.userId=actor.id;
 await d.exec(sql`UPDATE local_users SET password_hash='fixture-password',must_reset=0 WHERE id=${actor.id}`);
 await insertRow(d,'mfa_accounts',{principal:actor.principal,secret_enc:'migrated:authenticator-managed',recovery_hashes:'[]',last_counter:-1,created_at:time,authenticators_migrated:1});
 await insertRow(d,'mfa_authenticators',{id:'authenticator-'+label,principal:actor.principal,name:'Phone',secret_enc:'fixture',last_counter:-1,created_at:time,last_used_at:null});
 return actor;
}
/** A signed-in browser with a live MFA session, or one that ended. */
async function browser(actor,{live=true}={}){
 const at=Date.now(),primary=token(),session=token(),ends=live?at+900_000:at-1000;
 await insertRow(d,'mfa_sessions',{token_hash:sha(session),principal:actor.principal,created_at:at-2000,last_activity:at-2000,idle_expires_at:ends,expires_at:at+86_400_000});
 await insertRow(d,'local_auth_sessions',{token_hash:sha(primary),user_id:actor.id,auth_version:1,created_at:at,expires_at:at+86_400_000,pending_until:at+600_000,mfa_hash:sha(session)});
 return {primary,session};
}
const owner=await account('owner',['*']),technician=await account('technician',['update','plugins.manage','portal.users.manage','view']);
const ownerBrowser=await browser(owner);
const answer=async response=>({status:response.status,body:await response.json(),cache:response.headers.get('cache-control')});
const get=async actor=>{current=actor;return answer(await api.GET());};
const post=async(actor,session,payload,from=origin)=>{current=actor;return answer(await api.POST(new Request(origin+'/api/portal-update',{method:'POST',headers:sessionHeaders(session,{'Content-Type':'application/json',Origin:from}),body:JSON.stringify(payload)})));};
const refused=({status,body})=>[status,body.messageKey];

/** Stores exactly these releases, and when a list was last read completely. */
async function stored(versions,checkedAt=1000){
 await d.exec(sql`DELETE FROM portal_releases`);await d.exec(sql`DELETE FROM portal_update_state`);
 for(const [index,version] of versions.entries())await insertRow(d,'portal_releases',{version,published_at:index?index*100:null,notes:'Notes of '+version,notes_truncated:index===1});
 if(checkedAt!==null)await insertRow(d,'portal_update_state',{id:1,checked_at:checkedAt});
}
const shown=(version,index)=>({version,publishedAt:index?index*100:null,notes:'Notes of '+version,notesTruncated:index===1,url:`https://github.com/nodiverna/nodiverna/releases/tag/v${version}`});
const source=()=>d.one(sql`SELECT * FROM agent_release_source WHERE id=1`);
const audits=()=>d.query(sql`SELECT actor,action,target FROM audit ORDER BY id`);

test('only a global Owner gets the view; the refusal is FORBIDDEN',async()=>{
 portal({version:'0.1.0'});await stored(['0.2.0']);
 assert.deepEqual(refused(await get(technician)),[403,'apiError.portalUpdate.ownerOnly']);
 assert.equal((await get(technician)).body.code,'FORBIDDEN');
 assert.equal(serverText('apiError.portalUpdate.ownerOnly').length>0,true);
 const {status,cache}=await get(owner);
 assert.deepEqual([status,cache],[200,'no-store']);
 current=null;assert.equal((await api.GET()).status,401);
});

test('available: every higher release, the newest first, with its step and its built URL',async()=>{
 portal({version:'0.9.1',kind:'quickstart'});
 const versions=['0.9.1','0.9.2','0.10.0','1.0.0','0.8.0'];
 await stored(versions);
 assert.deepEqual((await get(owner)).body,{
  current:{version:'0.9.1',kind:'release'},state:'available',
  releases:[{...shown('1.0.0',3),step:'major'},{...shown('0.10.0',2),step:'minor'},{...shown('0.9.2',1),step:'patch'}],
  installed:shown('0.9.1',0),check:{state:'idle',lastError:null,checkedAt:1000},install:'quickstart',
 });
});

test('current, unknown and development follow the running version, the stored releases and checked_at',async()=>{
 const view=async()=>{const {state,releases,installed,check}=(await get(owner)).body;return [state,releases.map(release=>release.version),installed?.version??null,check.checkedAt];};
 portal({version:'0.2.0'});
 await stored(['0.1.0','0.2.0']);assert.deepEqual(await view(),['current',[],'0.2.0',1000]);
 await stored(['0.1.0']);assert.deepEqual(await view(),['current',[],null,1000],'higher than every stored release');
 await stored([]);assert.deepEqual(await view(),['unknown',[],null,1000],'a complete list without a portal release');
 await stored([],null);assert.deepEqual(await view(),['unknown',[],null,null],'never checked');
 await stored(['0.2.0'],null);assert.deepEqual(await view(),['unknown',[],'0.2.0',null],'only a cut list: nothing says that 0.2.0 is the highest');
 await stored(['0.3.0'],null);assert.deepEqual(await view(),['available',['0.3.0'],null,null],'a higher version is enough, also from a cut list');
 for(const [version,build] of [['edge-abc1234',{version:'edge-abc1234',kind:'edge'}],['dev-abc1234',{version:'dev-abc1234',kind:'dev'}],[undefined,{version:'dev',kind:'dev'}],['0.1.0-rc.1',{version:'unknown',kind:'unknown'}]]){
  portal({version});
  await stored(['0.1.0','0.10.0','0.9.0']);
  const {body}=await get(owner);
  assert.deepEqual([body.current,body.state,body.installed],[build,'development',null],String(version));
  assert.deepEqual(body.releases,[shown('0.10.0',1)],'only the highest release, without a step');
  await stored([],null);assert.deepEqual(await view(),['development',[],null,null],String(version));
 }
});

test('the kind of installation comes from CONTAINER_APP_NAME, else from SERVERDESK_INSTALL_KIND',async()=>{
 for(const [env,expected] of [[{},'unknown'],[{app:'portal'},'azure'],[{app:'portal',kind:'compose'},'azure'],[{app:'',kind:'compose'},'compose'],[{kind:'compose'},'compose'],[{kind:'quickstart'},'quickstart'],
  [{kind:''},'unknown'],[{kind:'azure'},'unknown'],[{kind:'Compose'},'unknown'],[{kind:'<b>'},'unknown']]){
  portal({version:'0.1.0',...env});
  assert.deepEqual([(await get(owner)).body.install,portalInstallKind()],[expected,expected],JSON.stringify(env));
 }
 assert.equal(portalInstallKind({SERVERDESK_INSTALL_KIND:'compose'}),'compose');
});

test('the check part shows the state of the release source and the reason of the last failure',async()=>{
 portal({version:'0.1.0'});await stored(['0.1.0'],5);
 const check=async()=>(await get(owner)).body.check;
 const set=fields=>d.exec(sql`UPDATE agent_release_source SET lease_holder=${fields.until?'other':null},lease_until=${fields.until??null},requested_at=${fields.requested??null},last_started_at=${fields.started??null},last_status=${fields.status??null},last_error=${fields.error??null} WHERE id=1`);
 await set({started:10,status:'failed',error:'serverMessage.releaseImport.rateLimited'});
 assert.deepEqual(await check(),{state:'failed',lastError:'serverMessage.releaseImport.rateLimited',checkedAt:5});
 await set({started:10,status:'failed',error:'raw text'});assert.deepEqual(await check(),{state:'failed',lastError:null,checkedAt:5},'never an unknown text');
 await set({started:10,requested:11,status:'ok'});assert.equal((await check()).state,'queued');
 await set({started:10,requested:11,until:Date.now()+60_000,status:'ok'});assert.equal((await check()).state,'running');
 await set({started:10,status:'ok'});assert.equal((await check()).state,'idle');
});

test('Check now needs the same origin, the Owner right and a live MFA session, and no other action works',async()=>{
 portal({version:'0.1.0'});await stored(['0.2.0']);
 const untouched=[await source(),await audits()];
 assert.deepEqual(refused(await post(owner,ownerBrowser,{action:'check'},'https://evil.example')),[403,'apiError.request.invalidOrigin']);
 assert.deepEqual(refused(await post(technician,await browser(technician),{action:'check'})),[403,'apiError.portalUpdate.ownerOnly']);
 assert.deepEqual(refused(await post(technician,await browser(technician,{live:false}),{action:'check'})),[403,'apiError.portalUpdate.ownerOnly'],'the Owner right comes before MFA');
 assert.deepEqual(refused(await post(owner,await browser(owner,{live:false}),{action:'check'})),[401,'apiError.mfa.sessionExpiredSignIn']);
 for(const payload of [{},{action:'update'},{action:'Check'},{action:null}])assert.deepEqual(refused(await post(owner,ownerBrowser,payload)),[400,'apiError.request.invalid'],JSON.stringify(payload));
 assert.deepEqual([await source(),await audits()],untouched,'no refusal writes anything');
});

test('Check now asks for one check with one audit row and changes nothing while a check waits or runs',async()=>{
 portal({version:'0.1.0'});await stored(['0.2.0']);
 const first=await post(owner,ownerBrowser,{action:'check'});
 assert.deepEqual([first.status,first.cache,first.body.check.state,first.body.state,first.body.releases.length],[200,'no-store','queued','available',1],'the answer is the view');
 assert.deepEqual(first.body,(await get(owner)).body);
 const queued=await source(),rows=await audits();
 assert.deepEqual(rows,[{actor:owner.label,action:'Agent release check requested',target:'Agent releases'}]);
 assert.equal((await post(owner,ownerBrowser,{action:'check'})).body.check.state,'queued');
 assert.deepEqual([await source(),await audits()],[queued,rows],'queued: nothing changes');
 await d.exec(sql`UPDATE agent_release_source SET lease_holder='other',lease_until=${Date.now()+60_000},last_started_at=requested_at WHERE id=1`);
 const running=await source();
 assert.equal((await post(owner,ownerBrowser,{action:'check'})).body.check.state,'running');
 assert.deepEqual([await source(),await audits()],[running,rows],'running: nothing changes');
 await d.exec(sql`UPDATE agent_release_source SET lease_holder=NULL,lease_until=NULL WHERE id=1`);
});

test('GET /api/console has portalUpdate only for Owners and only while a newer version is stored',async()=>{
 const mfa={requireLiveSessions:async()=>{},requireMfa:async()=>{},isMfaEnabled:async()=>true,readMfaManagementProof:async()=>({guard:sql`TRUE`})};
 const consoleApi=sourceLoader()('app/api/console/route.ts',{...imports,'../identity/mfa':mfa,'./mfa':mfa,'@/lib/server/identity/mfa':mfa,
  '../agent/agent-protocol':{maintenanceBusy:async()=>false},'@/lib/server/agent/agent-protocol':{maintenanceBusy:async()=>false},
  '@/lib/management':{operations:{},safeTarget:()=>''},'@/lib/server/agent/agent-crypto':{sealAgentSecrets:async()=>({})},'@/agent/package-v3':{installerV3:()=>'',registrationV3:()=>''},
  '@/lib/server/agent/agent-dispatch':{dispatchSigner:()=>({publicKey:'fixture-job-key'}),JOB_SIGNING_KEY_MISSING:'missing'},
  '@/lib/diagnostics':{diagnosticDefinitions:{},diagnosticSecurityAccess:()=>false,isDiagnosticKind:()=>false},'@/lib/file-operations':{fileSecurityAccess:()=>false},
  '@/lib/server/devices/device-lifecycle':{removeDevice:async()=>({}),removeDevices:async()=>({}),sweepRemovedTransfers:async()=>{}},'@/lib/server/devices/rdp':{sweepRdp:async()=>{}}});
 const data=async actor=>{current=actor;const response=await consoleApi.GET(new Request(origin+'/api/console'));assert.equal(response.status,200);return response.json();};
 portal({version:'0.9.0'});await stored(['0.9.0','0.10.0','0.9.5'],null);
 assert.deepEqual((await data(owner)).portalUpdate,{version:'0.10.0',step:'minor'},'the highest version, also before a complete list');
 const other=await data(technician);
 assert.deepEqual(['portalUpdate' in other,JSON.stringify(other).includes('0.10.0')],[false,false],'another viewer never gets it');
 for(const [version,versions] of [['0.10.0',['0.9.0','0.10.0']],['1.0.0',['0.9.0']],['0.1.0',[]],['edge-abc1234',['0.10.0']],[undefined,['0.10.0']],['latest',['0.10.0']]]){
  portal({version});await stored(versions);
  assert.equal('portalUpdate' in await data(owner),false,String(version));
 }
});
