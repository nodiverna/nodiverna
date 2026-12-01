// Throwaway portal packages for the launcher and dispatch tests: a fresh P-256
// key, small synthetic trees (a server.js that answers the health path, a
// selfhost.mjs that records its calls) and a store with the packages of
// scripts/test-publisher.mjs (treeArchive).
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { portalPackageFiles } from '../../runtime/portal-package-verify.mjs';
import { treeArchive } from '../../scripts/test-publisher.mjs';

/** Why the tests with tar cannot run here, or false. */
export const tarMissing = spawnSync('tar', ['--version']).error ? 'tar is not installed' : false;

export const testKeys = () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { privateKey, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) };
};

/** The manifest object of a valid package; `changes` replace its keys. */
export const portalManifestOf = (version, archive, changes = {}) => ({
  kind: 'portal-package', schema: 1, version, platform: 'linux-x64', node: '22', baseLevel: 1,
  archive: { name: portalPackageFiles(version).archive, size: archive.length, sha256: crypto.createHash('sha256').update(archive).digest('hex') },
  migrations: { count: 51, last: '0050_portal_releases.sql' }, image: null, createdAt: '2026-12-01T10:00:00.000Z', ...changes,
});

/** A record over the exact manifest text, signed like scripts/portal-release.mjs does it. */
export function signedRecord(manifest, version, privateKey) {
  const text = typeof manifest === 'string' ? manifest : JSON.stringify(manifest);
  return { version, manifest: text, signature: crypto.sign('sha256', Buffer.from(text), { key: privateKey, dsaEncoding: 'der' }).toString('base64') };
}

// The app: it records its start, then it ends at once (exit), never becomes ready
// (never) or answers (ready). GET /exit/<code> ends it, and a stop signal ends it
// with 7 (on Windows, a signal ends it without this handler).
const server = (label, mode) => `
const fs=require('node:fs'),http=require('node:http');
const names=['SERVERDESK_VERSION','SERVERDESK_IMAGE_VERSION','SERVERDESK_LAUNCHER','SERVERDESK_SELF_UPDATE','SERVERDESK_IMAGE_BUILT','PORTAL_UPDATE_DIRECTORY','OBJECT_STORAGE_PATH','BACKUP_DIRECTORY'];
fs.appendFileSync(process.env.TEST_RECORD,JSON.stringify({kind:'app',label:${JSON.stringify(label)},pid:process.pid,ppid:process.ppid,cwd:process.cwd(),args:process.execArgv,ipc:typeof process.send,started:globalThis.startupRan===true,env:Object.fromEntries(names.map(name=>[name,process.env[name]]))})+'\\n');
if(${JSON.stringify(mode)}==='exit')process.exit(3);
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>process.exit(7));
http.createServer((request,response)=>{
  const exit=/^\\/exit\\/([0-9]+)$/.exec(request.url);
  if(exit){response.end('bye',()=>process.exit(Number(exit[1])));return;}
  response.writeHead(request.url==='/api/health/ready'&&${JSON.stringify(mode)}==='ready'?200:503);response.end(${JSON.stringify(label)});
}).listen(Number(process.env.PORT),'127.0.0.1');
`;

// selfhost.mjs: it records its call. For "migrate --check", the n-th call ends with
// the n-th code of the list (the last one repeats) and prints the pending names.
const selfhost = (label, codes, pending) => `
import fs from 'node:fs';
const record=process.env.TEST_RECORD,args=process.argv.slice(2);
const before=fs.existsSync(record)?fs.readFileSync(record,'utf8').split('\\n').filter(Boolean).map(line=>JSON.parse(line)).filter(entry=>entry.kind==='selfhost'&&entry.label===${JSON.stringify(label)}).length:0;
fs.appendFileSync(record,JSON.stringify({kind:'selfhost',label:${JSON.stringify(label)},args,cwd:process.cwd(),file:import.meta.filename,version:process.env.SERVERDESK_VERSION,launcher:process.env.SERVERDESK_LAUNCHER})+'\\n');
if(args[0]==='migrate'&&args[1]==='--check'){
  const codes=${JSON.stringify(codes)},code=codes[Math.min(before,codes.length-1)];
  if(code===1)console.error('ServerDesk: connect ECONNREFUSED');else console.log(JSON.stringify({applied:[],pending:${JSON.stringify(pending)},unknown:[]}));
  process.exitCode=code;
}else{console.log('output of ${label}');console.error('error output of ${label}');process.exitCode=23;}
`;

/** Writes a synthetic /app tree. */
export async function writeTree(directory, { label, mode = 'ready', codes = [0], pending = [], files = {} }) {
  const all = {
    'server.js': server(label, mode), 'runtime/startup.mjs': 'globalThis.startupRan = true;\n', 'scripts/selfhost.mjs': selfhost(label, codes, pending),
    'runtime/base-level.json': JSON.stringify({ baseLevel: 1, node: '22' }), 'drizzle/0000_first.sql': 'SELECT 1;\n', ...files,
  };
  for (const [name, content] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(directory, name)), { recursive: true });
    await writeFile(path.join(directory, name), content);
  }
}

/**
 * A temporary installation: an image tree, a run directory, an update directory
 * with a store, a record file and the facts of a linux-x64 image with Node.js 22.
 */
export async function portalInstallation({ image = {}, version = '1.0.0' } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'serverdesk-launcher-'));
  const at = name => path.join(root, name), keys = testKeys();
  const imageDirectory = at('app'), runDirectory = at('run'), updateDirectory = at('portal'), record = at('record.jsonl');
  await writeTree(imageDirectory, { label: 'image', ...image });
  await mkdir(runDirectory);
  await mkdir(path.join(updateDirectory, 'packages'), { recursive: true });
  const folderOf = name => path.join(updateDirectory, 'packages', name);
  const stateFile = path.join(updateDirectory, 'state.json');
  return {
    root, at, keys, imageDirectory, runDirectory, updateDirectory, stateFile, folderOf,
    facts: { publicKeyPem: keys.publicKeyPem, baseLevel: 1, platform: 'linux-x64', node: '22', version },
    // The update directory is on another file system than everything else.
    device: file => file === updateDirectory ? 2 : 1,
    env: { ...process.env, SERVERDESK_VERSION: version, PORTAL_UPDATE_DIRECTORY: updateDirectory, TEST_RECORD: record, CONTAINER_APP_NAME: '', PORTAL_SELF_UPDATE: '', SERVERDESK_LAUNCHER: '' },
    /** Adds a signed package. `manifest` changes the signed keys, `privateKey` signs it. */
    async add(name, tree = {}, { manifest = {}, privateKey = keys.privateKey } = {}) {
      const source = at(`tree-${name}`);
      await writeTree(source, { label: name, ...tree });
      const archive = treeArchive(source), files = portalPackageFiles(name);
      await rm(source, { recursive: true });
      await mkdir(folderOf(name), { recursive: true });
      await writeFile(path.join(folderOf(name), files.archive), archive);
      await writeFile(path.join(folderOf(name), files.record), JSON.stringify(signedRecord(portalManifestOf(name, archive, manifest), name, privateKey)));
      return { archive: path.join(folderOf(name), files.archive), record: path.join(folderOf(name), files.record) };
    },
    async state() { return JSON.parse(await readFile(stateFile, 'utf8')); },
    setState: state => writeFile(stateFile, JSON.stringify({ schema: 1, active: null, blocked: {}, pending: null, ...state })),
    /** What the synthetic trees recorded, in order. */
    async recorded() { return existsSync(record) ? (await readFile(record, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)) : []; },
    remove: () => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  };
}
