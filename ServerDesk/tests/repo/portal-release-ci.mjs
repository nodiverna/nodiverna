// The update package in the image workflow (.github/workflows/docker-image.yml):
// the order of the jobs and steps (package before the push; the second package
// and the image digest after it; the registry check before the key), the
// environment only on the job sign, the permissions, no secret in a run line,
// the draft before the release, no package for a run with none, and the
// build time. Staging takes the layout that upload-artifact produces
// (tests/support/upload-artifact-layout.mjs).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writePortalPackage } from '../../scripts/portal-release.mjs';
import { portalPackageFiles } from '../../runtime/portal-package-verify.mjs';
import { repositoryRoot, serverDeskRoot } from '../support/paths.mjs';
import { filesOfUploadPath, uploadArtifactLayout } from '../support/upload-artifact-layout.mjs';

const require = createRequire(import.meta.url);
// js-yaml is an existing ESLint dependency, not a new application dependency.
const yaml = createRequire(require.resolve('eslint/package.json'))('js-yaml');
const text = (await readFile(path.join(repositoryRoot, '.github', 'workflows', 'docker-image.yml'), 'utf8')).replaceAll('\r\n', '\n');
const workflow = yaml.load(text), { publish, sign, release } = workflow.jobs;
const agent = yaml.load(await readFile(path.join(repositoryRoot, '.github', 'workflows', 'agent-release.yml'), 'utf8')).jobs;
const at = (job, name) => { const index = job.steps.findIndex(step => step.name === name); assert.ok(index >= 0, name); return index; };
const step = (job, name) => job.steps[at(job, name)];
const ordered = (job, names) => names.reduce((before, name) => { const index = at(job, name); assert.ok(index > before, `${name} comes after the step before it`); return index; }, -1);
const onlyRelease = "steps.plan.outputs.release == 'true'";
/** The commands of a run script: continued lines are joined. */
const commands = run => run.replace(/\\\n\s*/g, '').trim().split('\n').map(line => line.trim());

test('publish makes the package before the push and compares it with the package of the pushed digest', () => {
  ordered(publish, ['Plan release', 'Audit dependencies', 'Set the build time', 'Build runtime image for the smoke test', 'Smoke test', 'Check the image version', 'Make the update package',
    'Log in to the GitHub Container Registry', 'Build and push', 'Bind the update package to the pushed image', 'Upload the update package']);
  const make = step(publish, 'Make the update package'), push = step(publish, 'Build and push'), bind = step(publish, 'Bind the update package to the pushed image');
  assert.deepEqual(commands(make.run), [
    'node scripts/portal-release.mjs package --image "$SMOKE_IMAGE" --version "$VERSION" --out "$RUNNER_TEMP/portal-package"',
    'node scripts/portal-release.mjs digests --dir "$RUNNER_TEMP/portal-package" --version "$VERSION"',
  ]);
  assert.deepEqual([push.id, push.if], ['push', undefined]);
  assert.deepEqual(bind.env, { VERSION: '${{ steps.plan.outputs.version }}', DIGEST: '${{ steps.push.outputs.digest }}' });
  assert.deepEqual(commands(bind.run), [
    'node scripts/portal-release.mjs package --image "$IMAGE@$DIGEST" --version "$VERSION" --out "$RUNNER_TEMP/portal-package-again"',
    'node scripts/portal-release.mjs bind --dir "$RUNNER_TEMP/portal-package" --again "$RUNNER_TEMP/portal-package-again" --version "$VERSION" --image "$IMAGE" --digest "$DIGEST"',
  ]);
  for (const entry of [make, bind]) assert.deepEqual([entry.shell, entry['continue-on-error'], entry['working-directory']], [undefined, undefined, 'ServerDesk'], 'bash -e stops at the first error');
});

test('a run with none makes no package, and sign and release run only for a release on main', () => {
  for (const name of ['Make the update package', 'Bind the update package to the pushed image', 'Upload the update package']) assert.equal(step(publish, name).if, onlyRelease, name);
  const others = publish.steps.filter(entry => /portal-/.test(JSON.stringify(entry))).map(entry => entry.name);
  assert.deepEqual(others, ['Make the update package', 'Bind the update package to the pushed image', 'Upload the update package'], 'no other step has to do with the package');
  for (const job of [sign, release]) assert.equal(job.if, "needs.publish.outputs.release == 'true' && github.ref == 'refs/heads/main'");
  assert.deepEqual([Object.keys(workflow.jobs), sign.needs, release.needs], [['publish', 'sign', 'release'], 'publish', ['publish', 'sign']]);
});

test('only sign has an environment and a key, in one step, and it runs no install and no build tool', () => {
  assert.deepEqual([publish.environment, sign.environment, release.environment], [undefined, 'agent-signing', undefined]);
  assert.deepEqual([workflow.permissions, publish.permissions, sign.permissions, release.permissions],
    [{ contents: 'read' }, { contents: 'read', packages: 'write' }, { contents: 'read', packages: 'read' }, { contents: 'write' }]);
  // GITHUB_TOKEN for the registry login is the only other secrets expression.
  assert.deepEqual([...JSON.stringify(workflow).matchAll(/secrets\.(\w+)/g)].map(match => match[1]), ['GITHUB_TOKEN', 'AGENT_RELEASE_SIGNING_KEY']);
  assert.deepEqual(sign.steps.filter(entry => JSON.stringify(entry).includes('secrets.')).map(entry => entry.name), ['Sign the release record']);
  for (const entry of Object.values(workflow.jobs).flatMap(job => job.steps)) assert.ok(!(entry.run ?? '').includes('${{'), `no expression in run: ${entry.name}`);
  for (const job of [sign, release]) {
    for (const entry of job.steps) assert.doesNotMatch(entry.run ?? '', /\b(?:pnpm|npm|npx|corepack|docker|curl|dotnet)\b/, entry.name);
    assert.deepEqual([...new Set(job.steps.filter(entry => entry.uses).map(entry => entry.uses.split('@')[0]))].filter(name => !['actions/checkout', 'actions/setup-node', 'actions/download-artifact', 'actions/upload-artifact'].includes(name)), []);
    assert.deepEqual(job.steps[0].with, { 'persist-credentials': false });
  }
});

test('sign stages outside the checkout, asks the registry before the key step and verifies afterwards', () => {
  ordered(sign, ['Download the update package', 'Copy the expected build files', 'Check the image digest in the registry', 'Sign the release record', 'Collect the release assets', 'Upload the release assets']);
  assert.equal(step(sign, 'Download the update package').with.path, '${{ runner.temp }}/portal-build');
  assert.equal(step(sign, 'Copy the expected build files').run, 'node scripts/portal-release.mjs stage --dir "$RUNNER_TEMP/portal-build" --version "$VERSION"');
  const check = step(sign, 'Check the image digest in the registry');
  assert.equal(check.run, 'node scripts/portal-release.mjs image-digest --image "$IMAGE" --version "$VERSION" --check');
  assert.deepEqual([check.env, check.if, check['continue-on-error']], [{ REGISTRY_USERNAME: '${{ github.actor }}', REGISTRY_TOKEN: '${{ github.token }}' }, undefined, undefined]);
  // The sign step is the one of the agent release, except for the file name and the script.
  const signing = step(sign, 'Sign the release record'), model = agent.sign.steps.find(entry => entry.name === 'Sign the release record');
  assert.deepEqual(signing.env, model.env);
  assert.equal(signing.run, model.run.replace('agent-release-key.pem', 'portal-release-key.pem').replace('sign-agent-release.mjs', 'sign-portal-release.mjs "$VERSION"'));
  for (const part of ['umask 077', `trap 'rm -f "$KEY_FILE"' EXIT`, 'unset RELEASE_KEY']) assert.ok(signing.run.includes(part), part);
  assert.deepEqual(commands(step(sign, 'Collect the release assets').run), [
    'node scripts/portal-release.mjs assets --out "$RUNNER_TEMP/portal-release" --version "$VERSION"',
    'node scripts/portal-release.mjs verify --dir "$RUNNER_TEMP/portal-release" --version "$VERSION" --require-image',
  ]);
  assert.equal(step(sign, 'Upload the release assets').with.path, '${{ runner.temp }}/portal-release');
  assert.equal(sign.env.VERSION, '${{ needs.publish.outputs.version }}');
});

test('release verifies before it changes anything, and publishes a complete draft as the latest release', () => {
  assert.deepEqual(release.steps.map(entry => entry.name), ['Check out', 'Set up Node.js', 'Download the release assets', 'Verify the release assets', 'Create the tag', 'Create the GitHub release']);
  assert.equal(step(release, 'Verify the release assets').run, 'node scripts/portal-release.mjs verify --dir "$RUNNER_TEMP/portal-release" --version "$VERSION" --require-image');
  assert.deepEqual(step(release, 'Download the release assets').with, { name: step(sign, 'Upload the release assets').with.name, path: '${{ runner.temp }}/portal-release' });
  assert.deepEqual([release.env.VERSION, release.env.TAG], ['${{ needs.publish.outputs.version }}', '${{ needs.publish.outputs.tag }}']);
  const lines = commands(step(release, 'Create the GitHub release').run), names = portalPackageFiles('$VERSION');
  assert.deepEqual(lines.slice(1, 3), [`ARCHIVE="${names.archive}"`, `RECORD="${names.record}"`], 'the same names as in the package check');
  assert.deepEqual(lines.filter(line => line.startsWith('gh release')), [
    'gh release upload "$TAG" "$ARCHIVE" "$RECORD" --clobber',
    'gh release create "$TAG" "$ARCHIVE" "$RECORD" "$@"',
    'gh release edit "$TAG" --draft=false --latest',
  ], 'the draft has both assets before it is published');
  assert.ok(lines.includes('set -- --verify-tag --draft --title "$TAG" --generate-notes --notes "$NOTES"'));
  const published = lines.indexOf('if [ "$draft" != "true" ]; then');
  assert.deepEqual([lines[published + 2], published < lines.indexOf('gh release upload "$TAG" "$ARCHIVE" "$RECORD" --clobber')], ['exit 0', true], 'a published release stays as it is');
});

test('the build time is set once, goes into both builds and stays the label of the pushed image', () => {
  const builds = publish.steps.filter(entry => entry.uses?.startsWith('docker/build-push-action@'));
  assert.equal(builds.length, 2);
  for (const build of builds) assert.ok(build.with['build-args'].split('\n').includes('SERVERDESK_IMAGE_BUILT=${{ steps.built.outputs.time }}'));
  const built = publish.steps.filter(entry => entry.id === 'built');
  assert.deepEqual(built.map(entry => entry.run), ['echo "time=$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$GITHUB_OUTPUT"']);
  assert.equal(built[0].if, undefined, 'also for edge and dev images');
  // metadata-action writes its own time; this line replaces it.
  assert.ok(publish.steps.find(entry => entry.id === 'meta').with.labels.split('\n').includes('org.opencontainers.image.created=${{ steps.built.outputs.time }}'));
});

test('the header describes the package, the order and the job sign', () => {
  const header = text.slice(0, text.indexOf('\nname:')).split('\n').map(line => line.replace(/^#\s?/, '')).join(' ');
  for (const part of [/The order for patch and minor has no cycle/, /A run with none makes no package/, /Only the job sign sees a key: it runs in the environment agent-signing/, /It runs no package install and no build tool/]) assert.match(header, part);
});

test('the sign job stages the package in the layout that upload-artifact produces', async () => {
  const upload = step(publish, 'Upload the update package'), download = step(sign, 'Download the update package'), stage = step(sign, 'Copy the expected build files');
  assert.equal(download.with.name, upload.with.name);
  assert.equal(upload.with['if-no-files-found'], 'error');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'serverdesk-portal-layout-')), version = '1.2.3', names = portalPackageFiles(version);
  try {
    // The runner's temporary folder is a folder of this workspace here.
    const temporary = 'runner-temp', folder = `${temporary}/portal-package`;
    await writePortalPackage({ version, out: path.join(directory, folder), archive: async file => { await writeFile(file, 'archive'); return { node: '22', baseLevel: 1, migrations: { count: 1, last: '0000_first.sql' } }; } });
    const line = upload.with.path.replace('${{ runner.temp }}', temporary);
    assert.equal(line, folder);
    const workspace = [...(await readdir(path.join(directory, folder))).map(name => `${folder}/${name}`), `${temporary}/portal-package-again/${names.archive}`, 'ServerDesk/scripts/portal-release.mjs'];
    const layout = uploadArtifactLayout([line], { [line]: filesOfUploadPath(line, workspace) });
    assert.deepEqual(layout.entries.map(item => item.entry).sort(), [names.archive, 'portal-artifact.json'].sort(), 'exactly the two files, without a folder');
    const downloaded = path.join(directory, temporary, 'portal-build'), checkout = path.join(directory, 'ServerDesk');
    await mkdir(downloaded);
    for (const { file, entry } of layout.entries) await writeFile(path.join(downloaded, entry), await readFile(path.join(directory, file)));
    for (const file of ['scripts/portal-release.mjs', 'scripts/app-release.mjs', 'runtime/portal-package-verify.mjs', 'runtime/release-version.mjs']) {
      await mkdir(path.dirname(path.join(checkout, file)), { recursive: true });
      await writeFile(path.join(checkout, file), await readFile(path.join(serverDeskRoot, file)));
    }
    const variables = { RUNNER_TEMP: path.join(directory, temporary), VERSION: version };
    const [program, ...args] = [...stage.run.matchAll(/"([^"]*)"|(\S+)/g)].map(match => (match[1] ?? match[2]).replace(/\$([A-Z_]+)/g, (_all, name) => variables[name]));
    assert.equal(program, 'node');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GITHUB_')));
    const result = spawnSync(process.execPath, args, { cwd: checkout, encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.startsWith(`Copied .build/portal-artifact.json, .build/${names.archive}.\n`), result.stdout);
    assert.deepEqual((await readdir(checkout)).sort(), ['.build', 'runtime', 'scripts'], 'the stage writes only into .build/');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
