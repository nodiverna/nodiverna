import { rm } from 'node:fs/promises';
import { imageFacts } from './check.mjs';
import { appArguments, createProcesses, exitCodeOf, stopChild, StopRequested } from './child.mjs';
import { imageRoot, portalEnvironment } from './environment.mjs';
import { clearAppFolders, extractPackage, imageRunDirectory, runFolders } from './extract.mjs';
import { selectPackages } from './select.mjs';
import { readState, withActive, withBlocked, writeState } from './state.mjs';
import { imageVersionOf, updateSupport } from './support.mjs';
import { checkMigrations, launcherTimes, waitUntilReady } from './trial.mjs';

// The start of the portal container (Dockerfile, CMD): the newest valid package
// of the store, else the version in the image. The launcher always runs from
// the image and stays the parent of the app. Any error with a package ends in
// the start of the image version, never in the end of the container.

const text = error => error instanceof Error ? error.message : String(error);

const listed = skipped => skipped.length ? ` Skipped: ${skipped.slice(0, 10).map(entry => `${entry.version} (${entry.reason})`).join(', ')}${skipped.length > 10 ? ` and ${skipped.length - 10} more` : ''}.` : '';

/**
 * Runs the portal until it ends and returns the exit code of the container.
 * Every option has the value of the image; tests pass their own.
 */
export async function runLauncher({
  env = process.env, imageDirectory = imageRoot, runDirectory = imageRunDirectory, signals = process, times = launcherTimes,
  device, facts, port = Number(env.PORT) || 3000, log = line => console.log(`ServerDesk: ${line}`), stdio = ['inherit', 'inherit', 'inherit', 'ipc'],
} = {}) {
  const processes = createProcesses(signals), imageVersion = imageVersionOf(env);
  const support = updateSupport({ env, create: true, ...(device ? { device } : {}) });
  const environment = version => portalEnvironment({ env, imageDirectory, version, selfUpdate: support.reason });
  const start = (directory, version) => processes.start(process.execPath, appArguments, { cwd: directory, env: environment(version), stdio });
  const context = { support, imageDirectory, imageVersion, runDirectory, processes, times, port, log, environment, start, ...(facts ? { facts } : {}) };
  try {
    let app = null;
    const skipped = [];
    if (support.supported) {
      try {
        app = await startPackage(context, skipped);
      } catch (error) {
        if (!(error instanceof StopRequested)) log(`The update packages cannot be used: ${text(error)}`);
      }
    }
    if (!app && processes.requested) return exitCodeOf({ code: null, signal: processes.requested });
    if (!app) {
      const why = support.supported ? (skipped.length ? listed(skipped) : ' The store has no package to start.') : ` This installation does not use update packages (${support.reason}).`;
      log(`Starting version ${JSON.stringify(imageVersion).slice(1, -1)} from the image.${why}`);
      app = start(imageDirectory, imageVersion);
    }
    const result = await app.exited;
    if (result.error) log(`The portal could not start: ${result.error.message}`);
    return exitCodeOf(result);
  } finally {
    processes.close();
  }
}

/**
 * Starts the highest valid package that can run and returns its process, or
 * null for the image version. `skipped` gets every package that did not start.
 */
async function startPackage(context, skipped) {
  const { support: { directory }, imageDirectory, imageVersion, runDirectory, log } = context;
  let state = await readState(directory, { keep: true, log });
  const save = async next => {
    state = next;
    try { await writeState(directory, next); } catch (error) { log(`The state file could not be written: ${text(error)}`); }
  };
  const selection = await selectPackages({ directory, facts: context.facts ?? imageFacts(imageDirectory, imageVersion), blocked: state.blocked, log });
  skipped.push(...selection.skipped);
  let candidates = selection.valid;
  while (candidates.length) {
    const [selected, ...lower] = candidates, { version } = selected;
    const skip = reason => { skipped.push({ version, reason }); candidates = lower; };
    let folder;
    try {
      await clearAppFolders(runDirectory);
      folder = await extractPackage({ package: selected, runDirectory, folder: runFolders.app, processes: context.processes });
    } catch (error) {
      if (context.processes.requested) throw new StopRequested(context.processes.requested);
      log(`The package ${version} could not be extracted: ${text(error)}`);
      skip('extractFailed');
      continue;
    }
    if (version === state.active) {
      log(`Starting version ${version} from a package.${listed(skipped)}`);
      return context.start(folder, version);
    }
    const { app, outcome } = await tryPackage({ ...context, folder, version, skipped });
    if (outcome === 'stopped') return app;
    if (outcome === 'ready') {
      await save(withActive(state, version));
      return app;
    }
    if (outcome === 'startFailed') await save(withBlocked(state, version, outcome));
    await rm(folder, { recursive: true, force: true }).catch(() => {});
    skip(outcome);
    // Without a database, only the version that ran before can start.
    if (outcome === 'databaseUnanswered') candidates = candidates.filter(entry => entry.version === state.active);
  }
  return null;
}

/**
 * The first start of a package. The outcomes: `ready`; `stopped` (a stop signal
 * of the container); `updateNeeded` (it needs a database update and was not
 * started); `databaseUnanswered` (not started); `startFailed` (it ended or did
 * not become ready, and it is stopped). Only `ready` and `stopped` have an app.
 */
async function tryPackage({ folder, version, skipped, processes, times, port, log, environment, start }) {
  const migrations = await checkMigrations({ directory: folder, version, env: environment(version), processes, times, log });
  if (migrations === 'pending') {
    log(`The package ${version} needs the update sequence, because the database needs an update first. It does not start.`);
    return { app: null, outcome: 'updateNeeded' };
  }
  if (migrations === 'unanswered') {
    log(`The database did not answer, so the package ${version} does not start now.`);
    return { app: null, outcome: 'databaseUnanswered' };
  }
  log(`Starting version ${version} from a package. This is its first start, and it must be ready within ${Math.round(times.readyLimit / 1000)} seconds.${listed(skipped)}`);
  const app = start(folder, version);
  const outcome = await waitUntilReady({ app, port, processes, times });
  if (outcome === 'ready') {
    log(`Version ${version} is ready and is now the active version.`);
    return { app, outcome };
  }
  if (outcome === 'stopped') return { app, outcome };
  log(`Version ${version} ${outcome === 'ended' ? 'ended before it was ready' : 'did not become ready in time'}. It is blocked (startFailed).`);
  if (outcome === 'timeout') await stopChild(app, times.stopLimit);
  return { app: null, outcome: processes.requested ? 'stopped' : 'startFailed' };
}
