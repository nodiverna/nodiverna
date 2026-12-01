// Release catalog lifecycle/view regressions supersede the removed campaign UI.
// Dev builds (X.Y.Z-dev.<sha7>): the catalog marks dev and never makes one latest, the bootstrap and the EXE
// download never serve one, a dev build is always deactivatable, GET answers devBuilds, a deploy of a dev build
// needs Import dev builds and follows the rank rules, and the devBuilds action is Owner only with MFA and audit.
// Deleting an agent release (lib/server/agent/release-deletion.ts): the rows that go, the one audit row, the rules
// (latest, open jobs), the Owner right and MFA session in the transaction, the rollback, races with a deploy on two
// real connections and the claim guard. The minimum portal version (minPortalVersion, SERVERDESK_VERSION): one
// stored catalog on several portal versions, the latest rule everywhere, the deploy and the claim of a planned
// update. Import again (reimport) with every refusal, and the Owner's lists: every
// stored release (verified or not, whatever its import row says), the newest 30 failures and every deletion record.
import {serverText} from '../support/server-text.mjs';
import {HttpError as realHttpError} from '../support/http-error.mjs';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,rmSync,statSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import test from 'node:test';
import ts from 'typescript';
import {sql} from '../../runtime/database.mjs';
import {releaseChunkKey} from '../../runtime/release-import.mjs';
import {createStorage} from '../../runtime/storage.mjs';
import {validateReleaseChangelog} from '../../scripts/release-changelog.mjs';
import {createTrigger,dropTrigger,sourceLoader,sourceDatabase,dbModule} from '../support/source-database.mjs';
import {hookDatabase} from '../support/hooked-database.mjs';
import {i18nRequire} from '../support/i18n-stubs.mjs';
import {serverDeskRoot} from '../support/paths.mjs';
const root=serverDeskRoot;
const require=createRequire(import.meta.url),publisher=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),otherKey=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),jobSigner=generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey.export({type:'pkcs8',format:'pem'}),origin='https://release.test';
const HttpError=realHttpError;
// A dev portal compares no versions. onPortal runs a case on another portal version.
delete process.env.SERVERDESK_VERSION;
async function onPortal(version,run){process.env.SERVERDESK_VERSION=version;try{return await run();}finally{delete process.env.SERVERDESK_VERSION;}}
const publisherJson={publicKey:publisher.publicKey.export({format:'pem',type:'spki'})};
const changed=async()=>new HttpError('apiError.release.rolloutChanged');
const compiled=new Map();
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
// Loads a source file with the given modules. Any other relative or '@/'
// import loads its real source with the same modules (a module '@/lib/x' also
// replaces './x'); the data layer is the shared lib/server/db.ts.
async function load(file,modules){return loadSync(path.join(root,file),modules,new Map());}
function loadSync(absolute,modules,loaded){
 if(loaded.has(absolute))return loaded.get(absolute).exports;
 let code=compiled.get(absolute);if(!code){code=ts.transpileModule(readFileSync(absolute,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText;compiled.set(absolute,code);}
 const state={exports:{}};loaded.set(absolute,state);
 new Function('require','module','exports',code)(name=>{
  if(Object.hasOwn(modules,name))return modules[name];
  const stub=i18nRequire(name);if(stub)return stub;
  if(name==='./db'||name==='../db'||name==='../../db')return dbModule();
  if(name.startsWith('.')||name.startsWith('@/')){
   const base=name.startsWith('@/')?path.join(root,name.slice(2)):path.resolve(path.dirname(absolute),name),target=[base,base+'.ts',path.join(base,'index.ts')].find(candidate=>existsSync(candidate)&&statSync(candidate).isFile());
   if(target){
    const alias='@/'+path.relative(root,target).split(path.sep).join('/').replace(/[.](?:ts|mts)$/,'').replace(/[/]index$/,'');
    if(Object.hasOwn(modules,alias))return modules[alias];
    return /[.](?:m?js|json)$/.test(target)?require(target):loadSync(target,modules,loaded);
   }
  }
  return require(name);
 },state,state.exports);return state.exports;
}
/**
 * A release as the import stores it: a signed path-form manifest over real
 * bytes. The EXE file row has two chunks, so a download reads them in order.
 */
function release(version,createdAt=Date.now(),changelog,key=publisher.privateKey,minPortalVersion){
 const zip=Buffer.from(`zip of ${version} `.repeat(7)),exe=Buffer.from(`exe of ${version} `.repeat(11)),half=Math.floor(exe.length/2),exeChunks=[exe.subarray(0,half),exe.subarray(half)];
 const manifest=JSON.stringify({version,protocolVersion:3,minProtocolVersion:3,...(minPortalVersion?{minPortalVersion}:{}),os:['Windows 11 Pro'],arch:'x64',path:`/downloads/agent-${version}.zip`,sha256:sha256(zip),size:zip.length,layout:'single-exe',exe:{path:`/downloads/agent-${version}.exe`,sha256:sha256(exe),size:exe.length},...(changelog?{changelog}:{}),createdAt:new Date(createdAt).toISOString()});
 return {id:randomUUID(),version,manifest,signature:sign('sha256',Buffer.from(manifest),key).toString('base64'),sha256:sha256(zip),size:zip.length,createdAt,bytes:{zip,exe,exeChunks}};
}
async function fixture(run){
 const database=await sourceDatabase(),directory=mkdtempSync(path.join(os.tmpdir(),'sd-release-lifecycle-'));
 const storage=createStorage({OBJECT_STORAGE_DRIVER:'filesystem',OBJECT_STORAGE_PATH:path.join(directory,'objects')});
 let beforeBatch,beforeStatement,clock=Date.now(),owner=true;
 // beforeBatch runs once before the next transaction, beforeStatement once
 // before the next standalone statement it matches.
 const wrapped=hookDatabase(database,{
  transaction:async()=>{if(beforeBatch){const hook=beforeBatch;beforeBatch=null;await hook();}},
  statement:async(text,kind,inTransaction)=>{if(!inTransaction&&beforeStatement&&beforeStatement.match(text)){const hook=beforeStatement;beforeStatement=null;await hook.run();}},
 });
 const settings={SITE_ORIGIN:origin,AGENT_JOB_SIGNING_KEY:jobSigner};
 const server={db:()=>wrapped,HttpError,now:()=>clock,config:key=>settings[key]??'',sameOrigin:()=>{},requireViewer:async()=>({id:'owner',label:'owner@example.test',permissions:owner?['*']:[]}),body:request=>request.json(),guid:value=>typeof value==='string'&&/^[\da-f-]{36}$/.test(value),log:async()=>{},failure:error=>Response.json({error:error.message,messageKey:error.messageKey,params:error.params},{status:error.status??503,headers:{'Cache-Control':'no-store'}})};
 const app=await load('lib/server/agent/releases.ts',{'../context':server,'../../release-publisher.json':publisherJson});
 const serverId=randomUUID(),snapshot={protocolVersion:3,agentVersion:'4.7.0',mode:'Management',os:'Microsoft Windows 11 Pro',agentCapabilities:['agent-update','release-paths']},device={id:serverId,name:'HOST',revoked:0,management:1,snapshot:JSON.stringify(snapshot)};
 await database.exec(sql`INSERT INTO servers(id,name,token_hash,created_at,snapshot,management) VALUES(${serverId},${device.name},${'fixture'}, ${clock},${device.snapshot},1)`);
 // The release row, its file rows and its chunks, as runtime/release-import.mjs writes them.
 const save=async item=>{
  await database.exec(sql`INSERT INTO agent_releases(id,version,manifest,signature,sha256,size,created_at) VALUES(${item.id},${item.version},${item.manifest},${item.signature},${item.sha256},${item.size},${item.createdAt})`);
  const manifest=JSON.parse(item.manifest),chunk=bytes=>({sha256:sha256(bytes),size:bytes.length});
  for(const bytes of [item.bytes.zip,...item.bytes.exeChunks])await storage.put(releaseChunkKey(sha256(bytes)),bytes);
  for(const [entry,chunks] of [[manifest,[chunk(item.bytes.zip)]],[manifest.exe,item.bytes.exeChunks.map(chunk)]])await database.exec(sql`INSERT INTO agent_release_files(release_id,path,size,sha256,chunks) VALUES(${item.id},${entry.path},${entry.size},${entry.sha256},${JSON.stringify(chunks)})`);
 };
 const latest=release('4.9.0',clock-10000),old=release('4.8.0',clock-5000,{features:['Neue Agentfunktion'],fixes:['Verbindungsfehler korrigiert']});
 await save(latest);await save(old);
 // The rows of a release go as a delete removes them.
 const drop=async id=>{await database.exec(sql`DELETE FROM agent_release_files WHERE release_id=${id}`);await database.exec(sql`DELETE FROM agent_release_states WHERE release_id=${id}`);await database.exec(sql`DELETE FROM agent_releases WHERE id=${id}`);};
 const queue=async(state='pending')=>{const id=randomUUID();await database.exec(sql`INSERT INTO jobs(id,server_id,action,target,parameters,state,created_at,actor,actor_email,actor_principal) VALUES(${id},${serverId},'agent-update',${old.version},${JSON.stringify({releaseId:old.id,manifest:old.manifest,signature:old.signature})},${state},${clock},${'owner'},${'owner@example.test'},${'private:owner@example.test'})`);return id;};
 try{await run({database,wrapped,app,old,latest,server,settings,serverId,device,snapshot,save,drop,queue,storage,guard:sql`TRUE`,setBatch:hook=>{beforeBatch=hook;},setStatement:hook=>{beforeStatement=hook;},setOwner:value=>{owner=value;},tick:(ms=1000)=>clock+=ms});}finally{await database.close();rmSync(directory,{recursive:true,force:true});}
}

test('release catalog marks highest version Latest and exposes only publisher-signed notes',async()=>fixture(async({app,old,latest})=>{
 const catalog=await app.releases();assert.equal(catalog[0].id,latest.id);assert.equal(catalog[0].latest,true);assert.equal(catalog[1].latest,false);assert.equal(catalog[1].active,true);assert.deepEqual(catalog[1].changelog,{features:['Neue Agentfunktion'],fixes:['Verbindungsfehler korrigiert']});assert.equal(catalog[0].changelog,null);
 assert.equal('legacyForm' in catalog[0],false,'catalog items have no legacy form');
 assert.throws(()=>app.verifiedRelease(old.manifest.replace('Verbindungsfehler','Installationsfehler'),old.signature),{status:400,messageKey:'apiError.release.signatureInvalid'});
 await assert.rejects(app.disableRelease(latest.id,'owner',sql`TRUE`,changed),{status:409,messageKey:'apiError.release.latestStays'});
}));

test('disable cancels queued updates and preserves running signed envelopes',async()=>fixture(async({app,database,old,queue,guard})=>{
 const queued=await queue(),running=await queue('running'),runningBefore=await database.one(sql`SELECT parameters FROM jobs WHERE id=${running}`);
 const result=await app.disableRelease(old.id,'owner',guard,changed);assert.equal(result.cancelledJobs,1);assert.deepEqual(await database.one(sql`SELECT state,parameters FROM jobs WHERE id=${queued}`),{state:'cancelled',parameters:'{}'});assert.deepEqual(await database.one(sql`SELECT parameters FROM jobs WHERE id=${running}`),runningBefore);
 assert.equal((await app.releases()).find(item=>item.id===old.id).active,false);await assert.rejects(app.releaseById(old.id),error=>error.status===410&&error.messageKey==='apiError.release.disabled');
 assert.equal((await database.one(sql`SELECT state FROM agent_release_states WHERE release_id=${old.id}`)).state,'disabled');
}));

test('release management rechecks live authorization without partial queued-job cancellation',async()=>fixture(async({app,database,old,queue,setBatch})=>{
 await database.exec(sql`CREATE TABLE lifecycle_actor(enabled INTEGER)`);await database.exec(sql`INSERT INTO lifecycle_actor VALUES(1)`);const id=await queue();
 setBatch(()=>database.exec(sql`UPDATE lifecycle_actor SET enabled=0`));await assert.rejects(app.disableRelease(old.id,'owner',sql`EXISTS(SELECT 1 FROM lifecycle_actor WHERE enabled=1)`,changed),{messageKey:'apiError.release.rolloutChanged'});
 assert.equal(await database.one(sql`SELECT release_id FROM agent_release_states WHERE release_id=${old.id}`),null);assert.equal((await database.one(sql`SELECT state FROM jobs WHERE id=${id}`)).state,'pending');
}));

// policy replaces the stub of @/lib/server/identity/policy/can (the demoted Owner case).
async function releaseApi(context,proofs=[],policy,mfa){
 const versions=await load('lib/agent-update-state.ts',{'../ui/base/access-capabilities':await load('ui/base/access-capabilities.ts',{})});
 // The deploy looks up the target customers through the real core module (single customer here).
 const crossCustomer=await load('lib/server/identity/cross-customer.ts',{'../context':context.server});
 return load('app/api/releases/route.ts',{'@/lib/server/context':context.server,'@/lib/server/identity/access':{requireDevice:async(_viewer,id)=>context.devices?.get(id)??context.device,allowedDeviceIds:async()=>[context.serverId],principal:v=>v.principal??'private:'+v.label},'@/lib/server/identity/feature-authorization':{featureTargetsGuard:()=>(sql`TRUE`)},'@/lib/server/identity/policy/can':policy??{can:async v=>v.permissions.includes('*'),requireCan:async v=>{if(!v.permissions.includes('*'))throw new HttpError(403,serverText('apiError.policy.permissionMissing'));},viewerCanSql:()=>context.guard},'@/lib/server/identity/mfa':mfa??{requireMfa:async()=>{},mfaSessionFence:async()=>sql`TRUE`,requireLiveSessions:async()=>{}},'cloudflare:workers':{env:{}},'../../release-publisher.json':publisherJson,'@/lib/server/agent/agent-protocol':{modern:device=>device.snapshot?JSON.parse(device.snapshot):context.snapshot,maintenanceBusy:async()=>false},'@/lib/server/agent/releases':context.app,'@/lib/server/devices/rdp':{sweepRdp:async()=>{}},'@/lib/agent-update-state':versions,'@/lib/server/identity/cross-customer':crossCustomer,
  // No release action reads a step-up proof; the spy records any read (deploy and the retired token actions read none).
  '@/lib/server/identity/rbac':{prepareManagementAuthorization:async(_request,_viewer,value)=>{proofs.push(value);return {guard:sql`TRUE`,tokenHash:'fixture-proof',key:'fixture',sessionHash:'fixture'};}},'@/lib/step-up':await load('lib/step-up.ts',{})});
}
const request=payload=>new Request(origin+'/api/releases',{method:'POST',body:JSON.stringify(payload)});
test('deploy refuses deactivation between preflight and admission and keeps lifecycle admin only',async()=>fixture(async context=>{
 const api=await releaseApi(context);context.setBatch(()=>context.database.exec(sql`INSERT INTO agent_release_states VALUES(${context.old.id},'disabled',${Date.now()},'owner')`));
 const result=await api.POST(request({action:'deploy',releaseId:context.old.id,serverIds:[context.serverId],confirm:true}));assert.equal(result.status,409);assert.equal((await result.json()).messageKey,'apiError.release.rolloutChanged');assert.equal((await context.database.one(sql`SELECT count(*) AS count FROM jobs`)).count,0);
 context.setOwner(false);const denied=await api.POST(request({action:'delete',releaseId:context.old.id,confirm:true}));assert.equal(denied.status,403);
}));

async function channel(context){
 const noop=async()=>{},no=()=>false;
 return load('app/api/agent/channel/route.ts',{'@/lib/server/context':context.server,'@/lib/server/agent/agent-dispatch':await load('lib/server/agent/agent-dispatch.ts',{}),'@/lib/server/agent/agent-protocol':{agentFromBearer:async()=>context.device,assertAgentActive:noop,snapshot:()=>context.snapshot,releaseLease:noop,securityFile:no,lease:noop},'@/lib/server/identity/access':{resolvePrincipal:async()=>({id:'owner'}),requireDevice:noop,devicePermissionGuard:()=>(sql`TRUE`)},'@/lib/jobs/requirements':sourceLoader()('lib/jobs/requirements.ts'),'@/lib/server/devices/file-access':{requireFileAccess:noop},'@/lib/server/automation/runbooks':{tickAutomation:noop},'@/lib/server/automation/drift':{getDriftPolicy:async()=>null,ingestDrift:noop},'@/lib/server/devices/transfers':{verifyTransfer:noop,sweepTransfers:noop,transferAuthorizationGuard:()=>(sql`TRUE`)},'@/lib/server/devices/terminal-lifecycle':{sweepTerminalSessions:noop},'@/lib/server/devices/rdp':{sweepRdp:noop},'@/lib/server/devices/terminal-channel':{terminalReport:(await import('zod')).z.object({}),exchangeTerminals:async()=>[]},'@/lib/server/automation/desired-state':{advanceDesiredState:noop,checkPendingDesiredJob:async()=>true},'@/lib/server/automation/desired-state-result':await load('lib/server/automation/desired-state-result.ts',{}),'@/lib/server/automation/automation-device':{reconcileDeviceAutomation:noop,getAutomationDriftPolicy:async()=>({enabled:false})},'@/lib/job-expiry':await load('lib/job-expiry.ts',{}),'@/lib/agent-messages':await load('lib/agent-messages.ts',{'./i18n/messages/en':await load('lib/i18n/messages/en.ts',{})})});
}
test('agent dispatch rechecks a release after claiming and never sends a disabled signed envelope',async()=>fixture(async context=>{
 const id=await context.queue(),api=await channel(context);
 context.setStatement({match:sql=>sql.startsWith('SELECT id,action,target,parameters,created_at AS "createdAt" FROM jobs WHERE id='),run:()=>context.database.exec(sql`INSERT INTO agent_release_states VALUES(${context.old.id},'disabled',${Date.now()},'owner')`)});
 const response=await api.POST(request({serverId:context.serverId}));assert.equal(response.status,200);const dispatched=await response.json();assert.deepEqual(dispatched.jobs,[]);assert.deepEqual(dispatched.signedJobs,[],'no signed envelope for the cancelled job either');assert.equal((await context.database.one(sql`SELECT state FROM jobs WHERE id=${id}`)).state,'cancelled');
}));

test('future publishing requires bounded, version-specific changelog entries',()=>{
 assert.deepEqual(validateReleaseChangelog({version:'4.10.0',features:[' New capability '],fixes:[]},'4.10.0'),{features:['New capability'],fixes:[]});
 for(const notes of [{version:'4.9.0',features:['Feature'],fixes:[]},{version:'4.10.0',features:[],fixes:[]},{version:'4.10.0',features:['x'.repeat(201)],fixes:[]},{version:'4.10.0',features:['x'],fixes:[],untrusted:true}])assert.throws(()=>validateReleaseChangelog(notes,'4.10.0'));
});

// ---- Serving the newest release --------------------------------------------------
async function routes(context){
 const releaseSource=await load('lib/server/agent/release-source.ts',{'cloudflare:workers':{env:{BUCKET:context.storage}},'../context':context.server,'./context':context.server});
 const download=await load('lib/server/agent/agent-download.ts',{'./releases':context.app,'../context':context.server,'./release-source':releaseSource});
 return {
  bootstrap:await load('app/Agent-v3-release.json/route.ts',{'@/lib/server/agent/releases':context.app,'@/lib/server/context':context.server}),
  download:await load('app/api/agent/download/route.ts',{'@/lib/server/context':context.server,'@/lib/server/agent/agent-download':download,'@/lib/server/identity/policy/can':{requireCan:async()=>{}}}),
  files:await load('app/downloads/[file]/route.ts',{'@/lib/server/agent/release-source':releaseSource,'@/lib/server/context':context.server}),
 };
}
const read=async response=>({status:response.status,headers:response.headers,body:await response.json()});
test('the bootstrap route answers with the exact envelope of the latest release, ignores form and skips disabled releases',async()=>fixture(async context=>{
 const {bootstrap}=await routes(context),get=query=>bootstrap.GET(new Request(origin+'/Agent-v3-release.json'+query));
 for(const query of ['','?form=path','?form=url','?form=PATH']){
  const answer=await read(await get(query));
  assert.equal(answer.status,200,query);assert.deepEqual(answer.body,{manifest:context.latest.manifest,signature:context.latest.signature},query);
  for(const [header,value] of [['cache-control','no-store'],['content-type','application/json; charset=utf-8'],['x-content-type-options','nosniff']])assert.equal(answer.headers.get(header),value,`${query} ${header}`);
 }
 // A disabled highest version is not the latest: the next active release is served (after the 30 s cache).
 await context.database.exec(sql`INSERT INTO agent_release_states VALUES(${context.latest.id},'disabled',${Date.now()},'owner')`);
 context.tick(30000);
 assert.equal((await read(await get(''))).body.manifest,context.old.manifest);
 await context.drop(context.old.id);
 context.tick(30000);
 const none=await read(await get('?form=path'));
 assert.deepEqual([none.status,none.body.messageKey,none.headers.get('cache-control')],[404,'apiError.release.noneAvailable','no-store'],'without a latest release');
}));

test('the bootstrap route reads the catalog at most once per 30 s: concurrent requests share one read, no release is cached, a failed read is not, and the Owner download stays uncached',async()=>fixture(async context=>{
 // Counts the catalog reads (the release rows of releases()); a failure can be injected into the next read.
 let reads=0,breakNext=false;
 hookDatabase(context.database,{statement:async text=>{if(/FROM agent_releases r ORDER BY/.test(text)){reads++;if(breakNext){breakNext=false;throw new Error('the database is not reachable');}}}});
 const {bootstrap,download}=await routes(context),get=()=>bootstrap.GET(new Request(origin+'/Agent-v3-release.json'));
 const envelope=release=>({manifest:release.manifest,signature:release.signature});
 const headers=answer=>['cache-control','content-type','x-content-type-options'].map(header=>answer.headers.get(header));
 // 5 concurrent and 3 sequential requests within 30 s: one read, the same exact answer.
 const concurrent=await Promise.all(Array.from({length:5},async()=>read(await get())));
 const sequential=[];for(let n=0;n<3;n++){context.tick(9000);sequential.push(await read(await get()));}
 assert.equal(reads,1,'one catalog read within the TTL');
 for(const answer of [...concurrent,...sequential]){assert.equal(answer.status,200);assert.deepEqual(answer.body,envelope(context.latest));assert.deepEqual(headers(answer),['no-store','application/json; charset=utf-8','nosniff']);}
 // A release imported meanwhile is served once the 30 s are over.
 const newer=release('4.10.0',Date.now());await context.save(newer);
 assert.deepEqual((await read(await get())).body,envelope(context.latest),'within the TTL the cached release');
 context.tick(3001);
 assert.deepEqual((await read(await get())).body,envelope(newer),'after the TTL the new release');
 assert.equal(reads,2);
 // The other callers of latestRelease() are not cached: the Owner download reads the catalog itself.
 await download.GET();assert.equal(reads,3,'the Owner download is not cached');
 // A failed read answers an error and is not cached: the next request reads again.
 context.tick(30000);breakNext=true;
 const failed=await get();assert.equal(failed.status,503);assert.equal(failed.headers.get('cache-control'),'no-store');
 assert.equal(reads,4);
 assert.deepEqual((await read(await get())).body,envelope(newer),'the next request reads again');
 assert.equal(reads,5);
 // No release: 404, cached for 30 s, then 200 once a release exists.
 for(const {id} of await context.database.query(sql`SELECT id FROM agent_releases`))await context.drop(id);
 context.tick(30000);
 const none=await read(await get());assert.deepEqual([none.status,none.body.messageKey,none.headers.get('cache-control')],[404,'apiError.release.noneAvailable','no-store']);
 const back=release('4.11.0',Date.now());await context.save(back);
 assert.equal((await read(await get())).status,404,'no release is cached too');
 assert.equal(reads,6);
 context.tick(30000);
 const found=await read(await get());assert.deepEqual([found.status,found.body],[200,envelope(back)]);
 assert.equal(reads,7);
}));

test('the Owner download streams the EXE of the latest release from its chunks with the signed SHA-256 and aborts on a wrong chunk',async()=>fixture(async context=>{
 const {download}=await routes(context),{exe,exeChunks}=context.latest.bytes,manifest=JSON.parse(context.latest.manifest);
 const response=await download.GET();
 assert.equal(response.status,200);
 for(const [header,value] of [['content-type','application/octet-stream'],['content-length',String(exe.length)],['content-disposition','attachment; filename="ServerDesk.Agent.exe"'],['cache-control','no-store'],['x-content-type-options','nosniff'],['x-agent-version','4.9.0'],['x-agent-sha256',manifest.exe.sha256],['x-agent-size',String(exe.length)]])assert.equal(response.headers.get(header),value,header);
 const body=Buffer.from(await response.arrayBuffer());
 assert.ok(body.equals(exe),'the whole EXE, its chunks in order');assert.equal(sha256(body),manifest.exe.sha256);
 // A changed chunk of the same length aborts the stream.
 const corrupt=Buffer.from(exeChunks[1]);corrupt[0]^=1;await context.storage.put(releaseChunkKey(sha256(exeChunks[1])),corrupt);
 await assert.rejects((await download.GET()).arrayBuffer());
 await context.storage.delete(releaseChunkKey(sha256(exeChunks[0])));
 await assert.rejects((await download.GET()).arrayBuffer(),/missing/);
 // Without a latest release: 404 noneAvailable.
 await context.drop(context.latest.id);
 await context.database.exec(sql`INSERT INTO agent_release_states VALUES(${context.old.id},'disabled',${Date.now()},'owner')`);
 const none=await read(await download.GET());assert.deepEqual([none.status,none.body.messageKey],[404,'apiError.release.noneAvailable']);
}));

test('GET /downloads serves only files of stored releases',async()=>fixture(async context=>{
 const {files}=await routes(context),get=file=>files.GET(new Request(`${origin}/downloads/${file}`),{params:Promise.resolve({file})});
 const zip=await get('agent-4.8.0.zip');assert.equal(zip.status,200);assert.ok(Buffer.from(await zip.arrayBuffer()).equals(context.old.bytes.zip));
 await context.database.exec(sql`INSERT INTO agent_release_states VALUES(${context.old.id},'disabled',${Date.now()},'owner')`);
 assert.equal((await get('agent-4.8.0.exe')).status,200,'a disabled release still serves dispatched updates');
 await context.drop(context.old.id);
 for(const file of ['agent-4.8.0.zip','agent-4.8.0.exe','ServerDesk-Agent-4.7.3-win-x64.exe','agent.exe']){const answer=await read(await get(file));assert.deepEqual([answer.status,answer.body.messageKey],[404,'apiError.download.fileNotFound'],file);}
}));

// ---- Deploy: one path envelope -----------------------------------------------------
async function secondDevice(context,capabilities){
 const id=randomUUID(),snapshot={...context.snapshot,agentCapabilities:capabilities},device={id,name:'OLD-HOST',revoked:0,management:1,snapshot:JSON.stringify(snapshot)};
 await context.database.exec(sql`INSERT INTO servers(id,name,token_hash,created_at,snapshot,management) VALUES(${id},${device.name},${'fixture-2'},${Date.now()},${device.snapshot},1)`);
 return device;
}
test('deploy gives every device the exact signed path envelope and refuses a device without release-paths before any write',async()=>fixture(async context=>{
 const older=await secondDevice(context,['agent-update']);
 context.devices=new Map([[context.device.id,context.device],[older.id,older]]);
 const proofs=[],api=await releaseApi(context,proofs),deploy=serverIds=>api.POST(request({action:'deploy',releaseId:context.latest.id,serverIds,confirm:true}));
 const count=async()=>Number((await context.database.one(sql`SELECT count(*) AS count FROM jobs`)).count);
 const refused=await deploy([context.device.id,older.id]);
 assert.equal(refused.status,409);const body=await refused.json();
 assert.equal(body.messageKey,'apiError.release.legacyFormUnavailable');assert.deepEqual(body.params,{name:'OLD-HOST'});
 assert.equal(body.error,serverText('apiError.release.legacyFormUnavailable',{name:'OLD-HOST'}));
 assert.equal(await count(),0,'no job of the request is written');
 const accepted=await deploy([context.device.id]);assert.equal(accepted.status,200,await accepted.clone().text());
 const job=await context.database.one(sql`SELECT parameters FROM jobs WHERE server_id=${context.device.id}`);
 assert.deepEqual(JSON.parse(job.parameters),{releaseId:context.latest.id,manifest:context.latest.manifest,signature:context.latest.signature},'the exact signed path-form envelope');
 assert.equal(proofs.length,0,'deploy relies on the MFA login session and reads no step-up proof');
}));

test('the record-only import action is gone: it answers like an unknown action and writes no release',async()=>fixture(async context=>{
 const api=await releaseApi(context),imported=release('4.11.0');
 const before=Number((await context.database.one(sql`SELECT count(*) AS n FROM agent_releases`)).n);
 const answers=[];
 for(const payload of [{action:'import',manifest:imported.manifest,signature:imported.signature},{action:'bogus',manifest:imported.manifest,signature:imported.signature}]){const response=await api.POST(request(payload));answers.push([response.status,(await response.json()).messageKey]);}
 assert.deepEqual(answers[0],answers[1],'import answers like an unknown action');
 assert.deepEqual(answers[0],[400,'apiError.release.pilotDevicesRequired']);
 assert.equal(Number((await context.database.one(sql`SELECT count(*) AS n FROM agent_releases`)).n),before,'no release row is written');
}));

test('a stored row without its file rows or with an absolute-form manifest is not in the catalog and not found',async()=>fixture(async context=>{
 const orphan=release('4.12.0');
 await context.database.exec(sql`INSERT INTO agent_releases(id,version,manifest,signature,sha256,size,created_at) VALUES(${orphan.id},${orphan.version},${orphan.manifest},${orphan.signature},${orphan.sha256},${orphan.size},${orphan.createdAt})`);
 assert.ok(!(await context.app.releases()).some(item=>item.id===orphan.id));
 await assert.rejects(context.app.releaseEnvelopes(orphan.id),{messageKey:'apiError.release.notFound'});
 const absolute=orphan.manifest.replace(`"path":"/downloads/agent-4.12.0.zip"`,`"url":"${origin}/downloads/agent-4.12.0.zip"`).replace(`"path":"/downloads/agent-4.12.0.exe"`,`"url":"${origin}/downloads/agent-4.12.0.exe"`);
 assert.throws(()=>context.app.verifiedRelease(absolute,sign('sha256',Buffer.from(absolute),publisher.privateKey).toString('base64')),{messageKey:'apiError.release.invalidReleaseManifest'});
}));

// ---- Release source (lib/server/agent/release-source.ts) -------------------------------------
test('release source: check is Owner only and writes an audit row, set-token and remove-token answer like an unknown action and change nothing, only Owners get source, and a stored bare reason comes back as its key',async()=>fixture(async context=>{
 const proofs=[],api=await releaseApi(context,proofs),token='github_pat_'+'Z9y8'.repeat(8);
 const json=async response=>({status:response.status,body:await response.json()});
 let answer=await json(await api.GET());
 // history: the bundled changelogs of every agent version, newest first, for every release viewer.
 const history=JSON.parse(readFileSync(path.join(root,'lib','agent-changelog-history.json'),'utf8'));
 assert.ok(Array.isArray(answer.body.history)&&answer.body.history.length>0);assert.deepEqual(answer.body.history,history);
 assert.deepEqual(answer.body.history.map(entry=>entry.version),[...answer.body.history.map(entry=>entry.version)].sort((x,y)=>{const [p,q]=[x.split('.').map(Number),y.split('.').map(Number)];return q[0]-p[0]||q[1]-p[1]||q[2]-p[2];}),'newest first');
 assert.deepEqual(Object.keys(answer.body).sort(),['campaigns','devBuilds','history','portal','releases','source']);
 assert.deepEqual(answer.body.source,{repository:'nodiverna/nodiverna',state:'idle',lastStartedAt:null,lastFinishedAt:null,lastError:null,devBuilds:false,
  imports:[[context.old,null],[context.latest,'latest']].map(([item,deleteBlocked])=>({tag:'agent-v'+item.version,kind:'agent',version:item.version,releaseId:item.id,source:null,importedAt:item.createdAt,verified:true,deleteBlocked})),failures:[],deleted:[]},'the view has no token fields');
 answer=await json(await api.POST(request({action:'check'})));
 assert.deepEqual([answer.status,answer.body.source.state,proofs.length],[200,'queued',0],'check needs no step-up and queues a check');
 assert.deepEqual(Object.keys(answer.body.source).sort(),['deleted','devBuilds','failures','imports','lastError','lastFinishedAt','lastStartedAt','repository','state'],'the check answer has no token fields');
 const requested=(await context.database.one(sql`SELECT requested_at FROM agent_release_source WHERE id=1`)).requested_at;
 const checks=async()=>(await context.database.query(sql`SELECT actor,action,target,scope,server_id FROM audit WHERE action='Agent release check requested'`));
 assert.deepEqual(await checks(),[{actor:'owner@example.test',action:'Agent release check requested',target:'Agent releases',scope:'portal',server_id:null}],'check writes one audit row');
 context.tick();answer=await json(await api.POST(request({action:'check'})));
 assert.deepEqual([answer.status,answer.body.source.state],[200,'queued'],'a second check while queued answers the unchanged view');
 assert.equal((await context.database.one(sql`SELECT requested_at FROM agent_release_source WHERE id=1`)).requested_at,requested,'nothing changes while a check is queued');
 assert.equal((await checks()).length,1,'a second check while queued writes no audit row');
 // The retired token actions: the answer of an unknown action, no row, audit or proof change.
 await context.database.exec(sql`INSERT INTO mfa_management_proofs(token_hash,principal,session_hash,expires_at) VALUES('fixture-proof','fixture','fixture',${Date.now()+60000})`);
 const row=async()=>context.database.one(sql`SELECT * FROM agent_release_source WHERE id=1`),auditCount=async()=>Number((await context.database.one(sql`SELECT count(*) AS n FROM audit`)).n),proofRows=async()=>Number((await context.database.one(sql`SELECT count(*) AS n FROM mfa_management_proofs`)).n);
 const before=[await row(),await auditCount(),await proofRows()];
 const unknown=await json(await api.POST(request({action:'rotate-everything'})));
 assert.deepEqual([unknown.status,unknown.body.messageKey],[400,'apiError.release.pilotDevicesRequired'],'an unknown action');
 for(const payload of [{action:'set-token',token,managementToken:'proof-1'},{action:'set-token',token:'ghp_short'},{action:'remove-token',managementToken:'proof-2'}]){
  answer=await json(await api.POST(request(payload)));
  assert.deepEqual([answer.status,answer.body.messageKey],[unknown.status,unknown.body.messageKey],`${payload.action} answers like an unknown action`);
 }
 assert.deepEqual([await row(),await auditCount(),await proofRows(),proofs],[...before,[]],'no source row, audit row or proof changes, and no proof is read');
 const text=JSON.stringify((await json(await api.GET())).body);
 assert.ok(!text.includes(token)&&!/tokenSet/.test(text),'no answer has a token or a token field');
 // The importer stores the bare reason; the view gives its key. An unknown stored reason gives null.
 const time=Date.now();
 await context.database.exec(sql`INSERT INTO agent_release_imports(tag,version,source,status,reason,release_id,fingerprint,attempted_at,kind) VALUES('agent-v9.0.1','9.0.1','github','failed','rateLimited',NULL,'f1',${time},'agent'),('agent-v9.0.2','9.0.2','github','failed','somethingElse',NULL,'f2',${time+1},'agent'),('agent-v9.0.3','9.0.3','github','failed','serverMessage.releaseImport.signatureInvalid',NULL,'f3',${time+2},'agent')`);
 const reasons=Object.fromEntries((await json(await api.GET())).body.source.failures.map(item=>[item.tag,item.reason]));
 assert.deepEqual(reasons,{'agent-v9.0.1':'serverMessage.releaseImport.rateLimited','agent-v9.0.2':null,'agent-v9.0.3':'serverMessage.releaseImport.signatureInvalid'},'a bare reason maps to its key, an unknown one to null, a key stays');
 // A non-Owner with the update right sees the catalog without source and gets ownerOnly for check.
 context.setOwner(false);
 answer=await json(await api.GET());
 assert.deepEqual([answer.status,'source' in answer.body],[200,false]);
 assert.deepEqual(answer.body.history,history,'a non-Owner release viewer gets the history too');
 answer=await json(await api.POST(request({action:'check'})));
 assert.deepEqual([answer.status,answer.body.messageKey],[403,'apiError.releaseSource.ownerOnly'],'check');
 for(const payload of [{action:'set-token',token,managementToken:'proof-3'},{action:'remove-token',managementToken:'proof-3'}]){
  answer=await json(await api.POST(request(payload)));
  assert.deepEqual([answer.status,answer.body.messageKey],[400,'apiError.release.pilotDevicesRequired'],`${payload.action} for a non-Owner: an unknown action`);
 }
 assert.deepEqual(proofs,[],'no proof is ever read');
}));

test('release source: check by an Owner whose Owner role is removed in the database before the write answers ownerOnly, changes nothing and writes no audit row',async()=>fixture(async context=>{
 await context.database.exec(sql`CREATE TABLE release_source_owner(enabled INTEGER)`);await context.database.exec(sql`INSERT INTO release_source_owner VALUES(1)`);
 const live=async()=>Number((await context.database.one(sql`SELECT enabled FROM release_source_owner`)).enabled)===1;
 // The session still holds the Owner right (cached); only a fresh check and the SQL guard read the database.
 const policy={can:async(_viewer,_right,options)=>options?.fresh?live():true,requireCan:async()=>{},viewerCanSql:()=>sql`EXISTS(SELECT 1 FROM release_source_owner WHERE enabled=1)`};
 const api=await releaseApi(context,[],policy);
 const before=await context.database.one(sql`SELECT requested_at FROM agent_release_source WHERE id=1`);
 context.setBatch(()=>context.database.exec(sql`UPDATE release_source_owner SET enabled=0`));
 const response=await api.POST(request({action:'check'}));
 assert.deepEqual([response.status,(await response.json()).messageKey],[403,'apiError.releaseSource.ownerOnly']);
 assert.deepEqual(await context.database.one(sql`SELECT requested_at FROM agent_release_source WHERE id=1`),before,'requested_at does not change');
 assert.equal(Number((await context.database.one(sql`SELECT count(*) AS n FROM audit`)).n),0,'no audit row');
}));

// ---- Dev builds ----------------------------------------------------------------------
const devVersion='4.10.0-dev.abc1234';
test('a dev build is listed with dev but never latest: the bootstrap and the EXE download keep the latest release, also with dev builds on; a dev build is always deactivatable',async()=>fixture(async context=>{
 const dev=release(devVersion,Date.now());await context.save(dev);
 await context.database.exec(sql`UPDATE agent_release_source SET dev_builds=true WHERE id=1`);
 const catalog=await context.app.releases();
 assert.deepEqual(catalog.map(item=>[item.version,item.dev,item.latest]),[[devVersion,true,false],['4.9.0',false,true],['4.8.0',false,false]],'by rank: the dev build of 4.10.0 ranks highest, the latest is the highest release');
 assert.equal((await context.app.latestRelease()).version,'4.9.0');
 const {bootstrap,download}=await routes(context);
 assert.deepEqual((await read(await bootstrap.GET(new Request(origin+'/Agent-v3-release.json')))).body,{manifest:context.latest.manifest,signature:context.latest.signature},'the bootstrap serves the latest release');
 assert.equal((await download.GET()).headers.get('x-agent-version'),'4.9.0','the EXE download serves the latest release');
 // A dev build of the base of the latest ranks below it; a newer dev build than another of the same base sorts first.
 const sameBase=release('4.9.0-dev.bbbbbbb',Date.now()+5);await context.save(sameBase);
 assert.deepEqual((await context.app.releases()).map(item=>item.version),[devVersion,'4.9.0','4.9.0-dev.bbbbbbb','4.8.0']);
 // The highest-ranked dev build can be deactivated: only the latest release stays.
 const result=await context.app.disableRelease(dev.id,'owner',context.guard,changed);
 assert.equal(result.release.version,devVersion);
 assert.equal((await context.app.releases()).find(item=>item.id===dev.id).active,false);
 await context.drop(sameBase.id);
 // With only dev builds: no latest, the bootstrap and the download answer noneAvailable.
 await context.drop(context.latest.id);await context.drop(context.old.id);
 await context.database.exec(sql`DELETE FROM agent_release_states WHERE release_id=${dev.id}`);
 assert.deepEqual((await context.app.releases()).map(item=>[item.version,item.latest]),[[devVersion,false]]);
 assert.equal(await context.app.latestRelease(),null);
 context.tick(30000);
 const none=await read(await bootstrap.GET(new Request(origin+'/Agent-v3-release.json')));
 assert.deepEqual([none.status,none.body.messageKey],[404,'apiError.release.noneAvailable']);
 const noDownload=await read(await download.GET());
 assert.deepEqual([noDownload.status,noDownload.body.messageKey],[404,'apiError.release.noneAvailable']);
}));

test('deploy of a dev build: 409 devBuildsOff while off before any write; on, the rank rules: lower rank noDowngrade, the same string sameVersion, another dev build of the base is scheduled',async()=>fixture(async context=>{
 const dev=release(devVersion,Date.now());await context.save(dev);
 const api=await releaseApi(context),deploy=()=>api.POST(request({action:'deploy',releaseId:dev.id,serverIds:[context.serverId],confirm:true}));
 const jobs=async()=>Number((await context.database.one(sql`SELECT count(*) AS n FROM jobs`)).n);
 const on=(agentVersion)=>{context.devices=new Map([[context.serverId,{...context.device,snapshot:JSON.stringify({...context.snapshot,agentVersion})}]]);};
 on('4.9.0');
 let answer=await deploy();
 assert.deepEqual([answer.status,(await answer.json()).messageKey,await jobs()],[409,'apiError.release.devBuildsOff',0],'off: refused before any write');
 assert.equal(serverText('apiError.release.devBuildsOff'),'Dev builds are turned off. Turn on Import dev builds in Settings → Agent releases to deploy this build.');
 // The deploy of a release needs no switch.
 answer=await api.POST(request({action:'deploy',releaseId:context.old.id,serverIds:[context.serverId],confirm:true}));
 assert.equal((await answer.json()).messageKey,'apiError.release.noDowngrade','a release deploy keeps its own rules (4.8.0 below 4.9.0)');
 await context.database.exec(sql`UPDATE agent_release_source SET dev_builds=true WHERE id=1`);
 const cases=[['4.10.0','apiError.release.noDowngrade'],[devVersion,'apiError.release.sameVersion'],['4.11.0-dev.0000000','apiError.release.noDowngrade'],['broken','apiError.release.versionUnverifiable']];
 for(const [installed,key] of cases){on(installed);answer=await deploy();assert.deepEqual([answer.status,(await answer.json()).messageKey,await jobs()],[409,key,0],installed);}
 for(const installed of ['4.10.0-dev.bbbbbbb','4.9.0']){
  on(installed);answer=await deploy();
  assert.equal(answer.status,200,installed+': '+await answer.clone().text());
  assert.equal((await context.database.one(sql`SELECT target FROM jobs WHERE server_id=${context.serverId}`)).target,devVersion);
  await context.database.exec(sql`DELETE FROM jobs`);
 }
}));

test('the devBuilds action: Owner only before MFA, the same MFA as check, a boolean, one audit row per change and none for the same value; GET answers devBuilds to every release viewer',async()=>fixture(async context=>{
 const mfaCalls=[],mfa={requireMfa:async()=>{mfaCalls.push(1);if(mfaFail)throw new HttpError('apiError.mfa.loginRequired');},mfaSessionFence:async()=>sql`TRUE`,requireLiveSessions:async()=>{}};
 let mfaFail=false;
 const api=await releaseApi(context,[],undefined,mfa),post=payload=>api.POST(request(payload)),json=async response=>({status:response.status,body:await response.json()});
 const audits=async()=>(await context.database.query(sql`SELECT actor,action,target FROM audit WHERE action LIKE 'Agent dev builds%' ORDER BY at,action`)).map(row=>[row.action,row.target]);
 assert.equal((await json(await api.GET())).body.devBuilds,false,'off by default');
 // A non-Owner: ownerOnly before MFA.
 context.setOwner(false);mfaFail=true;
 let answer=await json(await post({action:'devBuilds',enabled:true}));
 assert.deepEqual([answer.status,answer.body.messageKey,mfaCalls.length],[403,'apiError.releaseSource.ownerOnly',0],'ownerOnly before MFA');
 // An Owner without MFA: the MFA error, nothing changes.
 context.setOwner(true);
 answer=await json(await post({action:'devBuilds',enabled:true}));
 assert.deepEqual([answer.status,answer.body.messageKey],[403,'apiError.mfa.loginRequired']);
 assert.deepEqual(await audits(),[]);
 mfaFail=false;
 for(const enabled of ['true',1,null,undefined]){answer=await json(await post({action:'devBuilds',enabled}));assert.deepEqual([answer.status,answer.body.messageKey],[400,'apiError.request.invalid'],String(enabled));}
 answer=await json(await post({action:'devBuilds',enabled:true}));
 assert.deepEqual([answer.status,Object.keys(answer.body),answer.body.source.devBuilds],[200,['source'],true],'the answer is { source }');
 assert.deepEqual(await audits(),[['Agent dev builds turned on','Agent releases']]);
 context.tick();answer=await json(await post({action:'devBuilds',enabled:true}));
 assert.deepEqual([answer.status,answer.body.source.devBuilds,(await audits()).length],[200,true,1],'the same value again writes nothing');
 context.tick();answer=await json(await post({action:'devBuilds',enabled:false}));
 assert.deepEqual([answer.body.source.devBuilds,await audits()],[false,[['Agent dev builds turned on','Agent releases'],['Agent dev builds turned off','Agent releases']]]);
 await post({action:'devBuilds',enabled:true});
 // Every release viewer gets devBuilds; only the Owner gets the source.
 context.setOwner(false);
 answer=await json(await api.GET());
 assert.deepEqual([answer.body.devBuilds,'source' in answer.body],[true,false]);
}));

test('the devBuilds action of an Owner whose Owner role goes away before the write answers ownerOnly and writes nothing',async()=>fixture(async context=>{
 await context.database.exec(sql`CREATE TABLE dev_builds_owner(enabled INTEGER)`);await context.database.exec(sql`INSERT INTO dev_builds_owner VALUES(1)`);
 const live=async()=>Number((await context.database.one(sql`SELECT enabled FROM dev_builds_owner`)).enabled)===1;
 const policy={can:async(_viewer,_right,options)=>options?.fresh?live():true,requireCan:async()=>{},viewerCanSql:()=>sql`EXISTS(SELECT 1 FROM dev_builds_owner WHERE enabled=1)`};
 const api=await releaseApi(context,[],policy);
 context.setBatch(()=>context.database.exec(sql`UPDATE dev_builds_owner SET enabled=0`));
 const response=await api.POST(request({action:'devBuilds',enabled:true}));
 assert.deepEqual([response.status,(await response.json()).messageKey],[403,'apiError.releaseSource.ownerOnly']);
 assert.equal((await context.database.one(sql`SELECT dev_builds FROM agent_release_source WHERE id=1`)).dev_builds,false);
 assert.equal(Number((await context.database.one(sql`SELECT count(*) AS n FROM audit`)).n),0);
}));

// ---- Deleting a release ----------------------------------------------------------------
/**
 * The route with a live Owner right and MFA session that the test can end: can() and requireMfa answer from the
 * request start, the SQL guards and the fresh checks read live_guard.
 */
async function guardedApi(context){
 await context.database.exec(sql`CREATE TABLE live_guard(owner INTEGER,mfa INTEGER)`);await context.database.exec(sql`INSERT INTO live_guard VALUES(1,1)`);
 const live=async column=>Number((await context.database.one(sql`SELECT ${sql.ident(column)} AS value FROM live_guard`)).value)===1;
 const policy={can:async(v,_right,options)=>options?.fresh?live('owner'):v.permissions.includes('*'),requireCan:async v=>{if(!v.permissions.includes('*'))throw new HttpError('apiError.policy.permissionMissing');},viewerCanSql:()=>sql`EXISTS(SELECT 1 FROM live_guard WHERE owner=1)`};
 const mfa={requireMfa:async()=>{},mfaSessionFence:async()=>sql`EXISTS(SELECT 1 FROM live_guard WHERE mfa=1)`,requireLiveSessions:async()=>{if(!await live('mfa'))throw new HttpError('apiError.mfa.sessionExpiredSignIn');}};
 const api=await releaseApi(context,[],policy,mfa);
 const post=async payload=>{const response=await api.POST(request(payload));return {status:response.status,body:await response.json()};};
 return {
  api,post,remove:(releaseId,extra={})=>post({action:'delete',releaseId,confirm:true,...extra}),view:async()=>(await (await api.GET()).json()),
  end:column=>context.database.exec(sql`UPDATE live_guard SET ${sql.ident(column)}=0`),restore:()=>context.database.exec(sql`UPDATE live_guard SET owner=1,mfa=1`),
 };
}
const rows=(database,statement)=>database.query(statement);
const auditRows=database=>rows(database,sql`SELECT actor,action,target,scope,server_id FROM audit ORDER BY id`);
const deletionRows=database=>rows(database,sql`SELECT tag,kind,version,deleted_by,reimport_requested_at FROM release_deletions ORDER BY tag`);
/** Everything a delete changes, to compare before and after a refused one. */
const everything=async database=>JSON.stringify(await Promise.all(['agent_releases','agent_release_files','agent_release_states','agent_release_imports','release_deletions','jobs','audit'].map(table=>rows(database,sql`SELECT * FROM ${sql.ident(table)} ORDER BY 1,2`))));
const importRow=(database,tag,status,{releaseId=null,reason=null,source='github',kind='agent',at=1}={})=>database.exec(sql`INSERT INTO agent_release_imports(tag,source,version,status,reason,release_id,fingerprint,attempted_at,kind) VALUES(${tag},${source},${tag.split('-v').at(-1)},${status},${reason},${releaseId},NULL,${at},${kind})
 ON CONFLICT (tag) DO UPDATE SET source=excluded.source,status=excluded.status,reason=excluded.reason,release_id=excluded.release_id`);

test('delete removes the release, file, state and import rows, writes one record and one audit row, and keeps a shared path; a repeated delete is 404',async()=>fixture(async context=>{
 const {database,old,latest}=context,{remove,view}=await guardedApi(context),{files,bootstrap}=await routes(context);
 // A disabled release with an import row under another tag; the latest release also serves the EXE path of the old one.
 await database.exec(sql`INSERT INTO agent_release_states VALUES(${old.id},'disabled',1,'owner')`);
 await importRow(database,'agent-v4.8.0','failed',{reason:'versionConflict'});await importRow(database,'agent-v4.8.0-renamed','imported',{releaseId:old.id});await importRow(database,'agent-v4.9.0','imported',{releaseId:latest.id});
 const exe=latest.bytes.exe;
 await database.exec(sql`INSERT INTO agent_release_files(release_id,path,size,sha256,chunks) VALUES(${latest.id},'/downloads/agent-4.8.0.exe',${exe.length},${sha256(exe)},${JSON.stringify(latest.bytes.exeChunks.map(bytes=>({sha256:sha256(bytes),size:bytes.length})))})`);
 const finished=[];for(const state of ['succeeded','failed','cancelled','expired'])finished.push(await context.queue(state));
 // The device that has the version installed does not block.
 await database.exec(sql`UPDATE servers SET snapshot=jsonb_set(snapshot::jsonb,'{agentVersion}','"4.8.0"')::text`);
 const answer=await remove(old.id);
 assert.deepEqual([answer.status,answer.body],[200,{ok:true,cancelledJobs:0}]);
 assert.deepEqual(await rows(database,sql`SELECT id FROM agent_releases`),[{id:latest.id}]);
 assert.deepEqual(await rows(database,sql`SELECT DISTINCT release_id FROM agent_release_files`),[{release_id:latest.id}]);
 assert.deepEqual(await rows(database,sql`SELECT release_id FROM agent_release_states`),[]);
 assert.deepEqual((await rows(database,sql`SELECT tag FROM agent_release_imports`)).map(row=>row.tag),['agent-v4.9.0'],'the import row of the release and of its tag');
 assert.deepEqual(await deletionRows(database),[{tag:'agent-v4.8.0',kind:'agent',version:'4.8.0',deleted_by:'owner',reimport_requested_at:null}]);
 assert.deepEqual(await auditRows(database),[{actor:'owner@example.test',action:'Agentrelease gelöscht',target:'4.8.0',scope:'portal',server_id:null}],'one audit row with the account; log() wrote none');
 assert.deepEqual((await rows(database,sql`SELECT id FROM jobs ORDER BY id`)).map(row=>row.id),[...finished].sort(),'the job history stays');
 const get=file=>files.GET(new Request(`${origin}/downloads/${file}`),{params:Promise.resolve({file})});
 assert.equal((await get('agent-4.8.0.zip')).status,404);
 assert.ok(Buffer.from(await (await get('agent-4.8.0.exe')).arrayBuffer()).equals(exe),'a path that another release provides serves its bytes');
 const data=await view();
 assert.deepEqual([data.releases.map(item=>item.id),data.source.imports.map(item=>item.releaseId),data.source.deleted.map(item=>item.tag)],[[latest.id],[latest.id],['agent-v4.8.0']]);
 await assert.rejects(context.app.releaseEnvelopes(old.id),{messageKey:'apiError.release.notFound'});
 const before=await everything(database),again=await remove(old.id);
 assert.deepEqual([again.status,again.body.messageKey,await everything(database)],[404,'apiError.release.notFound',before],'a repeated delete writes nothing');
 assert.equal((await bootstrap.GET(new Request(origin+'/Agent-v3-release.json'))).status,200);
}));

test('delete clears the bootstrap answer of this process after the commit, never before it',async()=>fixture(async context=>{
 const {remove}=await guardedApi(context),{bootstrap}=await routes(context),served=async()=>(await read(await bootstrap.GET(new Request(origin+'/Agent-v3-release.json')))).body.manifest;
 assert.equal(await served(),context.latest.manifest);
 const newer=release('4.10.0');await context.save(newer);
 assert.equal(await served(),context.latest.manifest,'still the cached answer');
 assert.equal((await remove(context.old.id,{confirm:false})).status,400);
 assert.equal(await served(),context.latest.manifest,'a refused delete keeps the cache');
 assert.equal((await remove(context.latest.id)).status,200);
 assert.equal(await served(),newer.manifest,'within the 30 s the deleted release is not served any more');
}));

test('delete refuses the latest release, a release with an open job and broken requests; a refused request writes nothing and cancels no job',async()=>fixture(async context=>{
 const {database,old,latest}=context,{post,remove,view}=await guardedApi(context);
 const dev=release('4.10.0-dev.abc1234'),pluginId=randomUUID();await context.save(dev);
 await database.exec(sql`INSERT INTO plugin_releases(id,name,version,manifest,signature,sha256,size,created_at) VALUES(${pluginId},'dhcp','1.0.0','{}','x',${'a'.repeat(64)},1,1)`);
 const refused=async(label,answer,status,key)=>{const before=await everything(database),result=await answer();assert.deepEqual([result.status,result.body.messageKey,await everything(database)===before],[status,key,true],label);};
 for(const payload of [{releaseId:old.id},{releaseId:old.id,confirm:'true'},{releaseId:'not-an-id',confirm:true},{confirm:true}])await refused(JSON.stringify(payload),()=>post({action:'delete',...payload}),400,'apiError.release.releaseAndConfirmRequired');
 await refused('unknown',()=>remove(randomUUID()),404,'apiError.release.notFound');
 await refused('an id of a plugin release',()=>remove(pluginId),404,'apiError.release.notFound');
 await refused('latest',()=>remove(latest.id),409,'apiError.release.latestStays');
 const blocked=async()=>Object.fromEntries((await view()).releases.map(item=>[item.version,item.deleteBlocked]));
 assert.deepEqual(await blocked(),{'4.10.0-dev.abc1234':null,'4.9.0':'latest','4.8.0':null},'a dev build is never the latest');
 for(const [label,state,notBefore] of [['pending','pending',0],['scheduled','pending',Date.now()+6*86400000],['running','running',0]]){
  const id=await context.queue(state);await database.exec(sql`UPDATE jobs SET not_before=${notBefore} WHERE id=${id}`);
  assert.equal((await blocked())['4.8.0'],'inUse',label);
  await refused(label,()=>remove(old.id),409,'apiError.release.inUse');
  await database.exec(sql`DELETE FROM jobs`);
 }
 // Open jobs count on every device, also beyond the 100 of campaigns; latest wins over inUse.
 const other=await secondDevice(context,[]),job=await context.queue();
 await database.exec(sql`UPDATE jobs SET server_id=${other.id},created_at=1 WHERE id=${job}`);
 for(let n=0;n<100;n++)await database.exec(sql`INSERT INTO jobs(id,server_id,action,target,parameters,state,created_at,actor,actor_email,actor_principal) VALUES(${randomUUID()},${context.serverId},'agent-update','x','{}','succeeded',${Date.now()},'owner','owner@example.test','private:owner@example.test')`);
 const data=await view();
 assert.deepEqual([data.campaigns.some(item=>item.id===job),data.releases.find(item=>item.id===old.id).deleteBlocked,data.source.imports.find(item=>item.releaseId===old.id).deleteBlocked],[false,'inUse','inUse']);
 await refused('a job on another device',()=>remove(old.id),409,'apiError.release.inUse');
 await database.exec(sql`UPDATE jobs SET parameters=${JSON.stringify({releaseId:latest.id})} WHERE id=${job}`);
 assert.equal((await blocked())['4.9.0'],'latest','latest before inUse');
 // A job of another kind and a job without JSON parameters never block.
 await database.exec(sql`UPDATE jobs SET action='plugin-install',parameters=${JSON.stringify({releaseId:old.id})} WHERE id=${job}`);
 assert.equal((await remove(old.id)).status,200);
 assert.equal((await remove(dev.id)).status,200,'a dev build');
 assert.deepEqual((await deletionRows(database)).map(row=>row.tag),['agent-v4.10.0-dev.abc1234','agent-v4.8.0']);
}));

test('delete needs the Owner right and the MFA session at the commit; a lost one answers its own error and a failed audit row rolls back everything',async()=>fixture(async context=>{
 const {database,old}=context,guarded=await guardedApi(context),before=await everything(database);
 for(const [column,key] of [['mfa','apiError.mfa.sessionExpiredSignIn'],['owner','apiError.policy.permissionMissing']]){
  // An open job shows that the answer is never "in use".
  const job=await context.queue(),withJob=await everything(database);
  context.setBatch(()=>guarded.end(column));
  const answer=await guarded.remove(old.id);
  assert.deepEqual([answer.status,answer.body.messageKey,await everything(database)===withJob],[key.includes('mfa')?answer.status:403,key,true],column);
  await guarded.restore();await database.exec(sql`DELETE FROM jobs WHERE id=${job}`);
 }
 assert.equal(await everything(database),before);
 context.setOwner(false);
 const denied=await guarded.remove(old.id);
 assert.deepEqual([denied.status,denied.body.messageKey],[403,'apiError.policy.permissionMissing'],'the right update alone is not enough');
 context.setOwner(true);
 await createTrigger(database,'delete_audit_fails','audit','BEFORE INSERT');
 assert.equal((await guarded.remove(old.id)).status,503);
 await dropTrigger(database,'delete_audit_fails');
 assert.equal(await everything(database),before,'a failed audit row rolls back the whole delete');
 assert.equal((await guarded.remove(old.id)).status,200);
}));

test('a deactivation that writes nothing answers why: gone, the MFA session, the Owner right or another change, never in use',async()=>fixture(async context=>{
 const guarded=await guardedApi(context),disable=()=>guarded.post({action:'disable',releaseId:context.old.id,confirm:true});
 for(const [hook,key] of [[()=>guarded.end('owner'),'apiError.policy.permissionMissing'],[async()=>{await guarded.end('owner');await guarded.end('mfa');},'apiError.mfa.sessionExpiredSignIn']]){
  context.setBatch(hook);
  assert.equal((await disable()).body.messageKey,key);
  await guarded.restore();
 }
 context.setBatch(()=>context.drop(context.old.id));
 const gone=await disable();
 assert.deepEqual([gone.status,gone.body.messageKey],[404,'apiError.release.notFound']);
 assert.deepEqual(await rows(context.database,sql`SELECT release_id FROM agent_release_states`),[],'no state row without its release');
}));

test('a delete and a deploy at the same time on two connections: exactly one wins and no open job is left for a deleted release',async()=>fixture(async context=>{
 const {database,wrapped}=context,guarded=await guardedApi(context),newer=release('4.9.5');await context.save(newer);
 const deploy=id=>guarded.post({action:'deploy',releaseId:id,serverIds:[context.serverId],confirm:true});
 const jobs=async()=>(await rows(database,sql`SELECT state,parameters FROM jobs`)).map(row=>[row.state,JSON.parse(row.parameters).releaseId]);
 /** Runs hook once, inside the open transaction, right after its first statement that matches. */
 const inside=(pattern,hook)=>{let done=false,result;wrapped.hooks.after=async(text,inTransaction)=>{if(done||!inTransaction||!pattern.test(text))return;done=true;result=await hook();};return ()=>{wrapped.hooks.after=null;return result;};};
 // The delete has read "no open job"; the deploy commits; the delete must run again and see the job.
 let other=inside(/^SELECT id FROM jobs WHERE action=/,()=>deploy(context.old.id)),first=await guarded.remove(context.old.id),second=other();
 assert.deepEqual([second.status,first.status,first.body.messageKey],[200,409,'apiError.release.inUse'],'the deploy wins');
 assert.deepEqual([await jobs(),(await rows(database,sql`SELECT id FROM agent_releases WHERE id=${context.old.id}`)).length],[[['pending',context.old.id]],1]);
 await database.exec(sql`DELETE FROM jobs`);
 // The deploy has written its job behind the guard; the delete commits; the deploy must run again without the release.
 other=inside(/^INSERT INTO jobs/,()=>guarded.remove(context.old.id));first=await deploy(context.old.id);second=other();
 assert.deepEqual([second.status,first.status,first.body.messageKey],[200,409,'apiError.release.rolloutChanged'],'the delete wins');
 assert.deepEqual([await jobs(),await rows(database,sql`SELECT id FROM agent_releases WHERE id=${context.old.id}`)],[[],[]]);
 // Before the deploy transaction starts.
 context.setBatch(()=>context.drop(context.latest.id));
 assert.equal((await deploy(context.latest.id)).body.messageKey,'apiError.release.rolloutChanged');
 assert.deepEqual(await jobs(),[]);
}));

test('agent dispatch never claims or sends an update whose release row is gone',async()=>fixture(async context=>{
 const waiting=await context.queue(),api=await channel(context);
 context.setStatement({match:text=>text.startsWith('SELECT id,action,target,parameters,created_at AS "createdAt" FROM jobs WHERE id='),run:()=>context.drop(context.old.id)});
 const dispatched=await (await api.POST(request({serverId:context.serverId}))).json();
 assert.deepEqual([dispatched.jobs,dispatched.signedJobs],[[],[]],'the release went between the claim and the dispatch');
 assert.equal((await context.database.one(sql`SELECT state FROM jobs WHERE id=${waiting}`)).state,'cancelled');
 // Past the poll limit of the channel, so this poll reaches the claim.
 context.tick(5000);
 const never=await context.queue(),next=await (await api.POST(request({serverId:context.serverId}))).json();
 assert.deepEqual([next.jobs,(await context.database.one(sql`SELECT state FROM jobs WHERE id=${never}`)).state],[[],'pending'],'a job without its release is not claimed');
}));

// ---- The minimum portal version -----------------------------------------------------------
const needs=(version,minPortalVersion)=>release(version,Date.now(),undefined,publisher.privateKey,minPortalVersion);
/** The bootstrap answer after the 30 s cache. */
const bootstrapped=async(context,bootstrap)=>{context.tick(30000);return read(await bootstrap.GET(new Request(origin+'/Agent-v3-release.json')));};

test('one stored catalog on several portal versions: the fields, the latest release, the bootstrap and the EXE download follow the version that runs now',async()=>fixture(async context=>{
 const next=needs('4.10.0','0.2.0'),far=needs('4.11.0','0.10.0');await context.save(next);await context.save(far);
 const api=await releaseApi(context),{bootstrap,download}=await routes(context),stored=await everything(context.database);
 const view=async()=>(await api.GET()).json();
 // [portal, the latest version, what is too old]; 4.9.0 and 4.8.0 have no field and need 0.1.0.
 const cases=[['0.1.0','4.9.0',['4.11.0','4.10.0']],['0.2.0','4.10.0',['4.11.0']],['0.9.0','4.10.0',['4.11.0']],['0.10.0','4.11.0',[]],['1.0.0','4.11.0',[]],
  ['dev','4.11.0',[]],['dev-abc1234','4.11.0',[]],['edge-abc1234','4.11.0',[]],['not a version','4.11.0',[]],['0.1.0','4.9.0',['4.11.0','4.10.0']]];
 for(const [portal,latest,tooOld] of cases)await onPortal(portal,async()=>{
  const data=await view();
  assert.deepEqual(data.releases.map(item=>[item.version,item.minPortalVersion]),[['4.11.0','0.10.0'],['4.10.0','0.2.0'],['4.9.0','0.1.0'],['4.8.0','0.1.0']],portal+': every release stays listed with its minimum');
  assert.deepEqual(data.releases.filter(item=>item.portalTooOld!==false).map(item=>[item.version,item.portalTooOld]),tooOld.map(version=>[version,true]),portal+': portalTooOld is always a boolean');
  assert.deepEqual(data.releases.filter(item=>item.latest).map(item=>item.version),[latest],portal+': the one latest release');
  assert.deepEqual(data.releases.filter(item=>item.deleteBlocked==='latest').map(item=>item.version),[latest],portal+': the delete rule');
  assert.deepEqual(data.source.imports.map(item=>item.verified),[true,true,true,true],portal+': verified as before');
  assert.equal((await bootstrapped(context,bootstrap)).body.manifest,data.releases.find(item=>item.latest).manifest,portal+': the bootstrap and the installers');
  assert.equal((await download.GET()).headers.get('x-agent-version'),latest,portal+': the EXE download');
 });
 assert.equal(await everything(context.database),stored,'nothing is stored: the same catalog on every version');
 // Owners also get the version and the kind of the portal; other release viewers do not.
 for(const [value,version,kind] of [['0.1.0','0.1.0','release'],['edge-abc1234','edge-abc1234','edge'],['','dev','dev'],['other text','unknown','unknown']])
  assert.deepEqual((await onPortal(value,view)).portal,{version,kind},value);
 context.setOwner(false);
 const other=await onPortal('0.1.0',view);
 assert.deepEqual(Object.keys(other).sort(),['campaigns','devBuilds','history','releases'],'no portal and no source');
 assert.deepEqual(other.releases.map(item=>[item.version,item.minPortalVersion,item.portalTooOld]),[['4.11.0','0.10.0',true],['4.10.0','0.2.0',true],['4.9.0','0.1.0',false],['4.8.0','0.1.0',false]]);
}));

test('a higher release that needs a newer portal can be deactivated and deleted; the latest usable one stays; without a usable release the answers are those for no release',async()=>fixture(async context=>{
 const {database}=context,next=needs('4.10.0','0.2.0'),far=needs('4.11.0','0.3.0');await context.save(next);await context.save(far);
 const {post,remove}=await guardedApi(context),{bootstrap,download}=await routes(context),disable=id=>post({action:'disable',releaseId:id,confirm:true});
 const stays=async item=>{for(const answer of [await disable(item.id),await remove(item.id)])assert.deepEqual([answer.status,answer.body.messageKey],[409,'apiError.release.latestStays'],item.version);};
 await onPortal('0.2.0',()=>stays(next));
 await onPortal('0.1.0',async()=>{
  await stays(context.latest);
  assert.equal((await disable(far.id)).status,200);
  assert.deepEqual((await context.app.releases()).map(item=>[item.version,item.active,item.portalTooOld,item.latest]),[['4.11.0',false,true,false],['4.10.0',true,true,false],['4.9.0',true,false,true],['4.8.0',true,false,false]]);
  assert.equal((await remove(far.id)).status,200);
  // Only 4.10.0 is left, and this portal cannot use it.
  await context.drop(context.latest.id);await context.drop(context.old.id);
  assert.equal(await context.app.latestRelease(),null);
  for(const answer of [await bootstrapped(context,bootstrap),await read(await download.GET())])assert.deepEqual([answer.status,answer.body.messageKey],[404,'apiError.release.noneAvailable']);
 });
 // After the portal update the same stored release is the latest, without an import.
 await onPortal('0.2.0',async()=>assert.equal((await bootstrapped(context,bootstrap)).body.manifest,next.manifest));
 await onPortal('0.1.0',async()=>assert.equal((await remove(next.id)).status,200,'also the last release'));
 assert.deepEqual((await deletionRows(database)).map(row=>row.tag),['agent-v4.10.0','agent-v4.11.0']);
}));

test('a deploy of a release that needs a newer portal answers 409 portalTooOld with the minimum before any device check and changes nothing',async()=>fixture(async context=>{
 const next=needs('4.10.0','0.2.0'),dev=needs('4.12.0-dev.abc1234','0.4.0');await context.save(next);await context.save(dev);
 await context.database.exec(sql`UPDATE agent_release_source SET dev_builds=true WHERE id=1`);
 const api=await releaseApi(context),deploy=async(releaseId,serverIds=[context.serverId])=>{const response=await api.POST(request({action:'deploy',releaseId,serverIds,confirm:true}));return {status:response.status,body:await response.json()};};
 const before=await everything(context.database);
 await onPortal('0.1.9',async()=>{
  // A device that the deploy would refuse: the portal check comes first.
  context.devices=new Map([[context.serverId,{...context.device,snapshot:JSON.stringify({...context.snapshot,agentVersion:'4.13.0',agentCapabilities:['agent-update']})}]]);
  for(const [item,minimum] of [[next,'0.2.0'],[dev,'0.4.0']]){
   const answer=await deploy(item.id);
   assert.deepEqual([answer.status,answer.body.messageKey,answer.body.params,answer.body.error],[409,'apiError.release.portalTooOld',{version:minimum},serverText('apiError.release.portalTooOld',{version:minimum})]);
  }
  assert.equal((await deploy(context.latest.id)).body.messageKey,'apiError.release.noDowngrade','a usable release reaches the device checks');
  assert.equal((await deploy(randomUUID())).body.messageKey,'apiError.release.notFound','an unknown release');
 });
 assert.equal(await everything(context.database),before,'no job, customer entry or audit row');
 assert.equal(serverText('apiError.release.portalTooOld',{version:'0.2.0'}),'This agent release needs portal version 0.2.0 or later. Update the portal, then try again.');
 context.devices=undefined;
 for(const portal of ['0.2.0','dev','edge-abc1234','not a version'])await onPortal(portal,async()=>{
  assert.equal((await deploy(next.id)).status,200,portal);await context.database.exec(sql`DELETE FROM jobs`);
 });
 await onPortal('0.1.0',async()=>assert.equal((await deploy(context.latest.id)).status,200,'a release without the field'));
}));

test('the claim cancels a planned update that needs a newer portal and goes on with the next jobs; running jobs, jobs without the field and other portals do not change',async()=>fixture(async context=>{
 const {database}=context,next=needs('4.10.0','0.2.0');await context.save(next);
 const api=await channel(context);
 context.snapshot.agentCapabilities.push('refresh');
 let order=0;
 const add=async(action,parameters,{state='pending',concurrency=null,notBefore=0}={})=>{
  const id=randomUUID(),claimed=state==='running'?Date.now()+600000:null;
  await database.exec(sql`INSERT INTO jobs(id,server_id,action,target,parameters,state,created_at,not_before,actor,actor_email,actor_principal,concurrency,claimed_at,last_progress) VALUES(${id},${context.serverId},${action},'x',${JSON.stringify(parameters)},${state},${Date.now()+order++},${notBefore},'owner','owner@example.test','private:owner@example.test',${concurrency},${claimed},${claimed})`);
  return id;
 };
 const update=(item,options)=>add('agent-update',{releaseId:item.id,manifest:item.manifest,signature:item.signature},options);
 const row=id=>database.one(sql`SELECT state,parameters,result FROM jobs WHERE id=${id}`);
 // Each poll is past the poll limit of the channel.
 const poll=async(portal,extra={})=>{context.tick(5000);return onPortal(portal,async()=>{const response=await api.POST(request({serverId:context.serverId,...extra}));assert.equal(response.status,200);return response.json();});};
 const sent=answer=>answer.jobs.map(job=>job.id);
 const cancelled={state:'cancelled',parameters:'{}',result:'serverMessage.release.portalTooOld'};
 const clear=()=>database.exec(sql`DELETE FROM jobs`);

 // An older agent gets one job per poll: the cancelled update is not sent, the next job is.
 let tooOld=await update(next),following=await add('refresh',{});
 let answer=await poll('0.1.0');
 assert.deepEqual([await row(tooOld),sent(answer),answer.signedJobs.length],[cancelled,[following],1]);
 assert.ok(!JSON.stringify(answer).includes(next.signature),'the envelope is never sent');
 assert.equal(serverText('serverMessage.release.portalTooOld'),'The update was cancelled because this agent release needs a newer portal version.');
 await clear();

 // With parallel jobs, an update that waits for a running job holds the jobs behind it. One that needs a newer portal does not.
 context.snapshot.agentCapabilities.push('parallel-jobs');
 const running=await add('refresh',{marker:1},{state:'running',concurrency:'parallel'}),before=await row(running);
 const waiting=await update(context.old);following=await add('list-processes',{});
 context.snapshot.agentCapabilities.push('list-processes');
 assert.deepEqual([sent(await poll('0.1.0',{runningJobs:[running]})),(await row(waiting)).state],[[],'pending'],'a usable update waits and holds the next job');
 await database.exec(sql`DELETE FROM jobs WHERE id=${waiting}`);
 await database.exec(sql`DELETE FROM jobs WHERE id=${following}`);
 tooOld=await update(next);following=await add('list-processes',{});
 assert.deepEqual([sent(await poll('0.1.0',{runningJobs:[running]})),await row(tooOld),await row(running)],[[following],cancelled,before],'cancelled next to a running job, and the next job is claimed');
 await clear();

 // A running update is not touched, whatever its release needs.
 const runningUpdate=await update(next,{state:'running',concurrency:'sole'}),kept=await row(runningUpdate);
 assert.deepEqual([sent(await poll('0.1.0',{runningJobs:[runningUpdate]})),await row(runningUpdate)],[[],kept]);
 await clear();

 // Not due yet: the portal can still be updated before the planned time.
 const planned=await update(next,{notBefore:Date.now()+3600000});
 assert.deepEqual([sent(await poll('0.1.0')),(await row(planned)).state],[[],'pending']);
 await clear();

 // No field, a portal that is new enough, and a portal whose version has no order: claimed and sent.
 for(const [portal,item] of [['0.1.0',context.old],['0.2.0',next],['1.0.0',next],['dev',next],['edge-abc1234',next],['not a version',next]]){
  const id=await update(item);
  answer=await poll(portal);
  assert.deepEqual([answer.jobs.map(job=>[job.id,job.parameters.manifest]),(await row(id)).state],[[[id,item.manifest]],'running'],`${portal}: ${item.version}`);
  await clear();
 }
}));

// ---- Import again and the Owner's lists ----------------------------------------------------
test('reimport: every refusal, one audit row, a queued check is used, and a lost right or session changes nothing',async()=>fixture(async context=>{
 const {database}=context,guarded=await guardedApi(context),tag='agent-v4.8.0',dev='plugin-dhcp-v1.0.0-dev.abc1234';
 const reimport=value=>guarded.post({action:'reimport',tag:value}),source=()=>database.one(sql`SELECT * FROM agent_release_source WHERE id=1`);
 const snapshot=async()=>JSON.stringify([await source(),await rows(database,sql`SELECT * FROM release_deletions ORDER BY tag`),await auditRows(database)]);
 const refused=async(value,status,key)=>{const before=await snapshot(),answer=await reimport(value);assert.deepEqual([answer.status,answer.body.messageKey,await snapshot()===before],[status,key,true],`${JSON.stringify(value)}: ${key}`);};
 for(const value of [undefined,null,7,'','v4.8.0','agent-v4.8','agent-v4.8.0-rc1','plugin-DHCP-v1.0.0','agent-v4.8.0-dev.ABCDEF0',[tag],'agent-v'+'1'.repeat(200)+'.0.0'])await refused(value,400,'apiError.request.invalid');
 await refused(tag,404,'apiError.release.notFound');
 await guarded.remove(context.old.id);await database.exec(sql`DELETE FROM audit`);
 await database.exec(sql`INSERT INTO release_deletions(tag,kind,version,deleted_at,deleted_by) VALUES(${dev},'plugin','1.0.0-dev.abc1234',1,'owner'),('plugin-dhcp-v1.0.0','plugin','1.0.0',1,'owner')`);
 await refused(dev,409,'apiError.releaseSource.devBuildsOff');
 const now=context.tick();
 await database.exec(sql`UPDATE agent_release_source SET lease_holder='check',lease_until=${now+60000},last_started_at=${now} WHERE id=1`);
 await refused(tag,409,'apiError.releaseSource.checkRunning');
 await database.exec(sql`UPDATE agent_release_source SET lease_holder=NULL,lease_until=NULL WHERE id=1`);
 for(const [column,key] of [['mfa','apiError.mfa.sessionExpiredSignIn'],['owner','apiError.releaseSource.ownerOnly']]){
  context.setBatch(()=>guarded.end(column));
  const before=await snapshot(),answer=await reimport(tag);
  assert.deepEqual([answer.body.messageKey,await snapshot()===before],[key,true],column);
  await guarded.restore();
 }
 context.setOwner(false);await refused(tag,403,'apiError.releaseSource.ownerOnly');context.setOwner(true);
 // A request in the millisecond of the last start still counts as queued.
 const answer=await reimport(tag);
 assert.deepEqual([answer.status,Object.keys(answer.body),answer.body.source.state,answer.body.source.deleted.find(item=>item.tag===tag).reimportRequested],[200,['source'],'queued',true]);
 const requestedAt=(await source()).requested_at,audit=target=>({actor:'owner@example.test',action:'Release import requested',target,scope:'portal',server_id:null});
 assert.deepEqual(await auditRows(database),[audit(tag)]);
 // Again: nothing changes. Another tag while the check is queued uses that check.
 context.tick();
 const unchanged=await snapshot();
 assert.deepEqual([(await reimport(tag)).status,await snapshot()===unchanged],[200,true],'a repeated request writes nothing');
 assert.equal((await reimport('plugin-dhcp-v1.0.0')).status,200);
 assert.deepEqual([(await source()).requested_at,(await auditRows(database)).map(row=>row.target)],[requestedAt,[tag,'plugin-dhcp-v1.0.0']]);
 await database.exec(sql`UPDATE agent_release_source SET dev_builds=true WHERE id=1`);
 assert.equal((await reimport(dev)).status,200,'a dev tag with dev builds on');
 // A failed audit row rolls back the request.
 await database.exec(sql`UPDATE release_deletions SET reimport_requested_at=NULL WHERE tag=${tag}`);
 const before=await snapshot();
 await createTrigger(database,'reimport_audit_fails','audit','BEFORE INSERT');
 assert.equal((await reimport(tag)).status,503);
 await dropTrigger(database,'reimport_audit_fails');
 assert.equal(await snapshot(),before);
}));

test('the Owner sees every stored release once, whatever its import row says, with its verified state, and can delete one the catalog refuses',async()=>fixture(async context=>{
 const {database,latest,old}=context,guarded=await guardedApi(context),tag='agent-v5.0.0';
 const cases=[['a folder import','imported',{source:'folder'},'folder'],['a GitHub import','imported',{source:'github'},'github'],['present','present',{},null],['a failure without an id','failed',{reason:'versionConflict',releaseId:null},null],['another release id','imported',{releaseId:randomUUID()},null],['no import row',null,{},null]];
 for(const [label,status,options,source] of cases){
  // Signed with key A, the portal uses key B; it would be the latest release.
  const stored=release('5.0.0',Date.now(),undefined,otherKey.privateKey);await context.save(stored);
  if(status)await importRow(database,tag,status,{releaseId:stored.id,...options});
  let data=await guarded.view();
  assert.deepEqual(data.source.imports.filter(item=>item.tag===tag),[{tag,kind:'agent',version:'5.0.0',releaseId:stored.id,source,importedAt:stored.createdAt,verified:false,deleteBlocked:null}],label);
  assert.equal(data.source.imports[0].releaseId,stored.id,`${label}: before the verified ones`);
  assert.deepEqual([data.releases.some(item=>item.id===stored.id),data.releases.find(item=>item.latest).id],[false,latest.id],`${label}: not in the catalog, never the latest`);
  assert.equal(data.source.failures.filter(item=>item.tag===tag).length,status==='failed'?1:0,label);
  await assert.rejects(context.app.releaseEnvelopes(stored.id),{messageKey:'apiError.release.notFound'});
  const job=await context.queue('running');await database.exec(sql`UPDATE jobs SET parameters=${JSON.stringify({releaseId:stored.id})} WHERE id=${job}`);
  data=await guarded.view();
  assert.equal(data.source.imports[0].deleteBlocked,'inUse',label);
  assert.equal((await guarded.remove(stored.id)).body.messageKey,'apiError.release.inUse',label);
  await database.exec(sql`UPDATE jobs SET state='succeeded' WHERE id=${job}`);
  assert.equal((await guarded.remove(stored.id)).status,200,label);
  data=await guarded.view();
  assert.deepEqual([data.source.imports.map(item=>item.releaseId),data.source.failures,data.source.deleted.map(item=>item.tag)],[[old.id,latest.id],[],[tag]],`${label}: the failed row of the tag goes too`);
 }
 // A broken manifest, changed metadata and a missing file row; a disabled release and a dev build can be verified.
 const broken=release('5.1.0'),changedSize=release('5.2.0'),missing=release('5.3.0'),dev=release('5.4.0-dev.abc1234');
 for(const item of [broken,changedSize,missing,dev])await context.save(item);
 await database.exec(sql`UPDATE agent_releases SET manifest='null' WHERE id=${broken.id}`);
 await database.exec(sql`UPDATE agent_releases SET size=size+1 WHERE id=${changedSize.id}`);
 await database.exec(sql`DELETE FROM agent_release_files WHERE release_id=${missing.id} AND path LIKE '%.zip'`);
 await database.exec(sql`INSERT INTO agent_release_states VALUES(${old.id},'disabled',1,'owner')`);
 const response=await guarded.api.GET(),text=await response.text(),{source}=JSON.parse(text);
 assert.equal(response.status,200,'one bad row does not break the answer');
 assert.deepEqual(Object.fromEntries(source.imports.map(item=>[item.version,item.verified])),{'5.1.0':false,'5.2.0':false,'5.3.0':false,'5.4.0-dev.abc1234':true,'4.9.0':true,'4.8.0':true});
 assert.ok(source.imports.slice(0,3).every(item=>!item.verified));
 const sourceText=JSON.stringify(source);
 assert.ok(!/manifest|signature|"present"/.test(sourceText),'no manifest, signature or present in the source');
 for(const item of [broken,changedSize,missing])assert.equal((await guarded.remove(item.id)).status,200,item.version);
}));

test('no limit hides a stored release or a deletion record: only failures stop at 30, and non-Owners get none of the lists',async()=>fixture(async context=>{
 const {database}=context,guarded=await guardedApi(context),time=Date.now();
 const unverified=release('3.0.0',10,undefined,otherKey.privateKey),valid=release('4.0.0',20);
 for(const item of [unverified,valid])await context.save(item);
 await database.transaction(async tx=>{
  for(let n=0;n<105;n++){
   const item=release(`4.1.${n}`,time+n),manifest=JSON.parse(item.manifest);
   await tx.exec(sql`INSERT INTO agent_releases(id,version,manifest,signature,sha256,size,created_at) VALUES(${item.id},${item.version},${item.manifest},${item.signature},${item.sha256},${item.size},${item.createdAt})`);
   for(const entry of [manifest,manifest.exe])await tx.exec(sql`INSERT INTO agent_release_files(release_id,path,size,sha256,chunks) VALUES(${item.id},${entry.path},${entry.size},${entry.sha256},'[]')`);
  }
  for(let n=0;n<35;n++){
   await tx.exec(sql`INSERT INTO plugin_releases(id,name,version,manifest,signature,sha256,size,created_at) VALUES(${randomUUID()},'dhcp',${`1.0.${n}`},'{}','x',${'a'.repeat(64)},1,${time+n})`);
   await tx.exec(sql`INSERT INTO agent_release_imports(tag,source,version,status,reason,attempted_at,kind) VALUES(${`agent-v9.0.${n}`},'github',${`9.0.${n}`},'failed','rateLimited',${1000+n},'agent')`);
   await tx.exec(sql`INSERT INTO release_deletions(tag,kind,version,deleted_at,deleted_by) VALUES(${`agent-v8.0.${n}`},'agent',${`8.0.${n}`},${1000+n},'owner')`);
  }
  // Import rows of releases that are gone take no place.
  for(let n=0;n<35;n++)await tx.exec(sql`INSERT INTO agent_release_imports(tag,source,version,status,release_id,attempted_at,kind) VALUES(${`agent-v7.0.${n}`},'github',${`7.0.${n}`},'imported',${randomUUID()},${time+n},'agent')`);
 });
 const data=await guarded.view(),{imports,failures,deleted}=data.source;
 assert.deepEqual([imports.length,failures.length,deleted.length],[2+2+105+35,30,35]);
 assert.ok(!data.releases.some(item=>item.id===valid.id),'the catalog shows the newest 100');
 const at=id=>imports.findIndex(item=>item.releaseId===id),firstVerified=imports.findIndex(item=>item.verified);
 assert.deepEqual([imports[at(valid.id)].verified,imports[at(unverified.id)].verified,at(unverified.id),firstVerified],[true,false,35,36],'a valid old release is verified; the oldest one that is not comes last of those, before the verified ones');
 const times=list=>list.map(item=>item.importedAt);
 assert.deepEqual(times(imports.slice(36)),[...times(imports.slice(36))].sort((a,b)=>b-a),'then the newest first');
 assert.deepEqual([failures[0].tag,failures.at(-1).tag,deleted[0].tag,deleted.at(-1).tag],['agent-v9.0.34','agent-v9.0.5','agent-v8.0.34','agent-v8.0.0']);
 assert.equal((await guarded.post({action:'reimport',tag:'agent-v8.0.0'})).status,200,'the oldest deletion record');
 for(const item of [unverified,valid])assert.equal((await guarded.remove(item.id)).status,200,item.version);
 context.setOwner(false);
 const other=await guarded.view();
 assert.deepEqual(['source' in other,other.releases.length,other.releases.some(item=>'deleteBlocked' in item)],[false,100,false]);
}));
