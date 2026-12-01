import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { appendFileSync, closeSync, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { registryDigest } from './app-release.mjs';
import { isPortalImage, parsePortalRecord, portalManifestProblem, portalPackageFiles, portalPackageLimits, portalPackagePlatform, verifyPortalArchive, verifyPortalRecord } from '../runtime/portal-package-verify.mjs';
import { isBaseVersion } from '../runtime/release-version.mjs';

// The update package of a portal release from the CI
// (.github/workflows/docker-image.yml). The archive is the complete /app tree
// of the released image, so the package and the image hold the same files. The
// order has no cycle: the archive, then the digest of the pushed image, then
// the signed manifest that names both (scripts/sign-portal-release.mjs).
// Node built-ins only: the sign and release jobs run this file without a package install.

/** The build metadata next to the archive. */
export const artifactFile = 'portal-artifact.json';
/** The signed record of scripts/sign-portal-release.mjs. */
export const signedRecordFile = '.build/portal-release.json';
const buildFolder = '.build';
const publicKeyFile = 'lib/release-publisher.json';
const migrationFile = /^\d{4}_.+\.sql$/;

const requireVersion = version => { if (!isBaseVersion(version)) throw new Error(`Portal version "${version}" must be X.Y.Z.`); };
const requireImage = (name, imageDigest) => { if (!isPortalImage({ name, digest: imageDigest })) throw new Error(`The image "${name}" and the digest "${imageDigest}" must be a repository name without a tag and sha256:<64 hex characters>.`); };

// A file name from a download, for an error text. Any other character becomes
// "?", so a name cannot write a workflow command into the log.
const shownName = name => name.slice(0, 100).replace(/[^\w.-]/g, '?');

/** The migrations entry of the manifest for the file names of a drizzle/ folder. */
export function migrationsOf(names) {
  const files = names.filter(name => migrationFile.test(name)).sort();
  if (!files.length) throw new Error('The package tree has no migration in drizzle/.');
  return { count: files.length, last: files.at(-1) };
}

/** Size and SHA-256 of a file, streamed. */
export async function fileDigest(file) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(file)) { hash.update(chunk); size += chunk.length; }
  return { size, sha256: hash.digest('hex') };
}

/**
 * The options of GNU tar (the tar of the image) for reproducible bytes: sorted
 * names, fixed times and a fixed numeric owner, no hard links, the GNU format
 * without other times, and gzip without a time and a name.
 */
export const archiveOptions = Object.freeze([
  '--create', '--format=gnu', '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '--hard-dereference', '--use-compress-program=gzip -n -9', '--file=-',
]);

/** Runs docker. The output goes to `stdout`, a file descriptor, or comes back as text. */
function docker(args, stdout = 'pipe') {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['ignore', stdout, 'pipe'], windowsHide: true });
    let output = '', problem = '';
    child.stdout?.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { problem = (problem + chunk).slice(-2000); });
    child.on('error', error => reject(new Error(`docker could not start: ${error.message}`)));
    child.on('close', code => { if (code === 0) resolve(output); else reject(new Error(`docker run failed (exit ${code}): ${problem.trim()}`)); });
  });
}

// The image has a Node.js of its own: it reads the facts from its own /app.
const factsScript = `const fs=require('node:fs');console.log(JSON.stringify({
  platform:process.platform+'-'+process.arch,node:process.versions.node.split('.')[0],
  base:JSON.parse(fs.readFileSync('/app/runtime/base-level.json','utf8')),migrations:fs.readdirSync('/app/drizzle')}))`;

/**
 * Writes the archive of the /app tree of an image to `file` and returns the
 * facts of the image. Nothing of the image starts except its tar and node,
 * without network and with a read-only file system.
 */
export async function archiveImage(image, file) {
  if (!/^[A-Za-z0-9][A-Za-z0-9./:@_-]*$/.test(image)) throw new Error(`Invalid image reference: ${image}`);
  const run = ['run', '--rm', '--network', 'none', '--read-only', '--env', 'LC_ALL=C', '--entrypoint'];
  const facts = JSON.parse(await docker([...run, 'node', image, '-e', factsScript]));
  if (facts.platform !== portalPackagePlatform) throw new Error(`The image ${image} is for ${facts.platform}, not ${portalPackagePlatform}.`);
  if (facts.base.node !== facts.node) throw new Error(`The image ${image} has Node.js ${facts.node}, but its runtime/base-level.json names ${facts.base.node}.`);
  const target = openSync(file, 'wx');
  try { await docker([...run, 'tar', image, ...archiveOptions, '--directory=/app', '.'], target); } finally { closeSync(target); }
  return { node: facts.node, baseLevel: facts.base.baseLevel, migrations: migrationsOf(facts.migrations) };
}

/**
 * Writes the archive and portal-artifact.json to `out`. `archive` writes the
 * archive file and returns the facts {node, baseLevel, migrations}; it is
 * archiveImage here and a synthetic tree in scripts/test-publisher.mjs.
 */
export async function writePortalPackage({ version, out, archive }) {
  requireVersion(version);
  const name = portalPackageFiles(version).archive, file = path.join(out, name);
  mkdirSync(out, { recursive: true });
  for (const existing of [file, path.join(out, artifactFile)]) if (existsSync(existing)) throw new Error(`${existing} exists already. Use an empty folder.`);
  let artifact;
  try {
    const { node, baseLevel, migrations } = await archive(file);
    const { size, sha256 } = await fileDigest(file);
    if (size > portalPackageLimits.archive) throw new Error(`${name} has ${size} bytes, more than 500 MiB.`);
    artifact = { version, name, size, sha256, platform: portalPackagePlatform, node, baseLevel, migrations };
  } catch (error) {
    rmSync(file, { force: true });
    throw error;
  }
  writeFileSync(path.join(out, artifactFile), JSON.stringify(artifact, null, 2) + '\n');
  return artifact;
}

/**
 * The parsed portal-artifact.json of the folder. It must be for this version,
 * and every value must pass the rules of the signed manifest. Before bind, it
 * has no image. The job that wrote the file runs third-party code, so an error
 * text never has a value of it, and the caller can print the checked values.
 */
export function readArtifact(directory, version) {
  requireVersion(version);
  let artifact;
  try { artifact = JSON.parse(readFileSync(path.join(directory, artifactFile), 'utf8')); } catch { throw new Error(`${artifactFile} is missing or not valid JSON.`); }
  if (artifact?.version !== version) throw new Error(`${artifactFile} is not for version ${version}.`);
  // The manifest that the signing script would make; only its time is not known yet.
  const problem = portalManifestProblem(JSON.parse(portalManifest({ artifact, image: artifact.image ?? null, createdAt: 0 })), version);
  if (problem) throw new Error(`${artifactFile} is not valid: ${problem}`);
  return artifact;
}

/** Stops unless the archive in the folder has the size and the SHA-256 of portal-artifact.json. */
async function checkedArtifact(directory, version) {
  const artifact = readArtifact(directory, version);
  const actual = await fileDigest(path.join(directory, artifact.name));
  if (actual.size !== artifact.size || actual.sha256 !== artifact.sha256) throw new Error(`${artifact.name} does not match ${artifactFile}.`);
  return artifact;
}

/**
 * Binds a package to the pushed image: `again` is the package of
 * <image>@<digest>. Both archives must have the same bytes. Then the image name
 * and the digest go into portal-artifact.json of `directory`.
 */
export async function bindPortalPackage({ directory, again, version, image, imageDigest }) {
  requireImage(image, imageDigest);
  const first = await checkedArtifact(directory, version), second = await checkedArtifact(again, version);
  if (JSON.stringify(first) !== JSON.stringify(second)) {
    throw new Error(`The package of ${image}@${imageDigest} (SHA-256 ${second.sha256}) differs from the package of the tested image (SHA-256 ${first.sha256}).`);
  }
  const artifact = { ...first, image: { name: image, digest: imageDigest } };
  writeFileSync(path.join(directory, artifactFile), JSON.stringify(artifact, null, 2) + '\n');
  return artifact;
}

/**
 * Copies the two build files of this version from a download folder into
 * .build/ of `to`. The job that made them runs third-party code, so the
 * folder may hold anything: a link or any other entry stops the run before
 * anything is copied, so nothing replaces a file of the checkout.
 */
export function stagePortalBuild({ from, to, version }) {
  requireVersion(version);
  const required = [artifactFile, portalPackageFiles(version).archive];
  for (const name of readdirSync(from).sort()) {
    const entry = lstatSync(path.join(from, name));
    if (entry.isSymbolicLink()) throw new Error(`The build artifact has a link: ${shownName(name)}.`);
    if (!entry.isFile() || !required.includes(name)) throw new Error(`The build artifact has an unexpected entry: ${shownName(name)}.`);
  }
  for (const name of required) if (!existsSync(path.join(from, name))) throw new Error(`The build artifact has no ${name}.`);
  readArtifact(from, version);
  mkdirSync(path.join(to, buildFolder), { recursive: true });
  for (const name of required) copyFileSync(path.join(from, name), path.join(to, buildFolder, name));
  return required.map(name => `${buildFolder}/${name}`);
}

/**
 * The manifest text of a package, with the keys in their fixed order.
 * @param {{ artifact: any, image: { name: string, digest: string } | null, createdAt: number }} input
 */
export function portalManifest({ artifact, image, createdAt }) {
  return JSON.stringify({
    kind: 'portal-package', schema: 1, version: artifact.version, platform: artifact.platform, node: artifact.node, baseLevel: artifact.baseLevel,
    archive: { name: artifact.name, size: artifact.size, sha256: artifact.sha256 }, migrations: { count: artifact.migrations?.count, last: artifact.migrations?.last },
    image, createdAt: new Date(createdAt).toISOString(),
  });
}

/**
 * Signs the manifest (ECDSA P-256, SHA-256, DER, base64, as for the agent) and
 * returns the record. The record must pass verifyPortalRecord with
 * `publicKeyPem`, so another key and an invalid manifest stop here.
 */
export function signPortalRecord({ artifact, image, createdAt, privateKey, publicKeyPem }) {
  if (privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('The release signing key must be a P-256 key.');
  const manifest = portalManifest({ artifact, image, createdAt });
  const signature = crypto.sign('sha256', Buffer.from(manifest), { key: privateKey, dsaEncoding: 'der' }).toString('base64');
  const record = { version: artifact.version, manifest, signature };
  verifyPortalRecord({ record, publicKeyPem, version: artifact.version });
  return record;
}

/** The text of a record file. */
export const recordText = record => JSON.stringify(record, null, 2) + '\n';

const pinnedKey = () => JSON.parse(readFileSync(publicKeyFile, 'utf8')).publicKey;

function showDigests(artifact, heading, env) {
  const rows = [['Archive', artifact.name], ['Bytes', artifact.size], ['SHA-256', artifact.sha256], ['Base level', artifact.baseLevel], ['Node.js', artifact.node],
    ['Migrations', `${artifact.migrations?.count}, last ${artifact.migrations?.last}`], ['Image', artifact.image ? `${artifact.image.name}@${artifact.image.digest}` : 'none yet']];
  for (const [label, value] of rows) console.log(`${label}: ${value}`);
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, [`### ${heading}`, '', '| Value | Content |', '| --- | --- |', ...rows.map(([label, value]) => `| ${label} | \`${String(value).replace(/[`|\r\n]/g, ' ')}\` |`), '', ''].join('\n'));
  }
}

/** Checks the record and the archive in the folder with the pinned key, and that nothing else is there. */
async function verify({ dir, version, requireImage: imageNeeded }) {
  requireVersion(version);
  const names = portalPackageFiles(version), publicKeyPem = pinnedKey();
  const record = parsePortalRecord(readFileSync(path.join(dir, names.record)));
  const manifest = verifyPortalRecord({ record, publicKeyPem, version });
  if (imageNeeded && manifest.image === null) throw new Error(`The manifest of portal ${version} names no image.`);
  await verifyPortalArchive({ file: path.join(dir, names.archive), manifest });
  for (const name of readdirSync(dir)) if (!Object.values(names).includes(name)) throw new Error(`The release assets have an unexpected entry: ${shownName(name)}.`);
  console.log(`Portal ${version}: the release assets match the signature of ${publicKeyFile}.${manifest.image ? ` Image: ${manifest.image.name}@${manifest.image.digest}` : ''}`);
}

/** Checks .build/portal-release.json and its archive and collects the two release assets in `out`. */
async function assets({ out, version }) {
  requireVersion(version);
  const names = portalPackageFiles(version);
  let content;
  try { content = readFileSync(signedRecordFile); } catch { throw new Error(`${signedRecordFile} is missing. Sign the build with scripts/sign-portal-release.mjs first.`); }
  const record = parsePortalRecord(content);
  const manifest = verifyPortalRecord({ record, publicKeyPem: pinnedKey(), version });
  mkdirSync(out, { recursive: true });
  // The copy has exactly the bytes that were checked.
  rmSync(path.join(out, names.archive), { force: true });
  await verifyPortalArchive({ file: path.join(buildFolder, names.archive), manifest, copyTo: path.join(out, names.archive) });
  writeFileSync(path.join(out, names.record), recordText(record));
  if (statSync(path.join(out, names.record)).size > portalPackageLimits.record) throw new Error(`${names.record} is larger than 16 KiB.`);
  console.log(`Portal ${version}: release assets in ${out}.`);
}

/**
 * The digest that the registry has for the tag of this version. With `check`,
 * .build/portal-artifact.json must name exactly this image and this digest.
 */
async function imageDigestOf({ image, version, check }, env) {
  requireVersion(version);
  const actual = await registryDigest({ image, version }, { env });
  if (check) {
    const bound = readArtifact(buildFolder, version).image;
    if (bound?.name !== image || bound?.digest !== actual) throw new Error(`The build artifact names ${bound ? `the image ${bound.name}@${bound.digest}` : 'no image'}, but the registry has ${image}@${actual} for the tag ${version}.`);
  }
  console.log(actual);
}

// CLI, run in ServerDesk:
//   package --image <ref> --version <v> --out <dir>       the archive of /app and portal-artifact.json
//   digests --dir <dir> --version <v>                     size and SHA-256 (also to GITHUB_STEP_SUMMARY)
//   bind --dir <dir> --again <dir> --version <v> --image <name> --digest sha256:<hex>
//                                                         compare both packages and store the image in --dir
//   stage --dir <dir> --version <v>                       copy only the expected build files into .build/
//   image-digest --image <name> --version <v> [--check]   the digest of the tag in the registry
//   assets --out <dir> --version <v>                      verify the signed build and collect the assets
//   verify --dir <dir> --version <v> [--require-image]    verify the assets with the pinned key
const usage = 'Usage: node scripts/portal-release.mjs package --image <ref> --version X.Y.Z --out <dir> | digests --dir <dir> --version X.Y.Z | bind --dir <dir> --again <dir> --version X.Y.Z --image <name> --digest sha256:<hex> | stage --dir <dir> --version X.Y.Z | image-digest --image <name> --version X.Y.Z [--check] | assets --out <dir> --version X.Y.Z | verify --dir <dir> --version X.Y.Z [--require-image]';
const commands = {
  package: { required: ['image', 'version', 'out'] }, digests: { required: ['dir', 'version'] }, bind: { required: ['dir', 'again', 'version', 'image', 'digest'] },
  stage: { required: ['dir', 'version'] }, 'image-digest': { required: ['image', 'version'], optional: ['check'] },
  assets: { required: ['out', 'version'] }, verify: { required: ['dir', 'version'], optional: ['require-image'] },
};

async function cli(argv, env) {
  const text = { type: 'string' }, flag = { type: 'boolean' };
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { image: text, version: text, out: text, dir: text, again: text, digest: text, check: flag, 'require-image': flag } });
  const [command, ...rest] = positionals, expected = Object.hasOwn(commands, command ?? '') ? commands[command] : null;
  if (!expected || rest.length || expected.required.some(name => !values[name]) || Object.keys(values).some(name => ![...expected.required, ...(expected.optional ?? [])].includes(name))) throw new Error(usage);
  const { version } = values;
  if (command === 'package') {
    console.log(JSON.stringify(await writePortalPackage({ version, out: values.out, archive: file => archiveImage(values.image, file) })));
  } else if (command === 'digests') showDigests(await checkedArtifact(values.dir, version), `Portal ${version} package`, env);
  else if (command === 'bind') {
    const artifact = await bindPortalPackage({ directory: values.dir, again: values.again, version, image: values.image, imageDigest: values.digest });
    showDigests(artifact, `Portal ${version} package of the pushed image`, env);
  } else if (command === 'stage') {
    console.log(`Copied ${stagePortalBuild({ from: values.dir, to: '.', version }).join(', ')}.`);
    showDigests(await checkedArtifact(buildFolder, version), `Portal ${version} package to sign`, env);
  } else if (command === 'image-digest') await imageDigestOf({ image: values.image, version, check: values.check }, env);
  else if (command === 'assets') await assets(values);
  else await verify({ dir: values.dir, version, requireImage: values['require-image'] });
}

const direct = process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (direct) {
  cli(process.argv.slice(2), process.env).catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
