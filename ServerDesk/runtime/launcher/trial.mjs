import http from 'node:http';
import { exitCodeOf, StopRequested, wait } from './child.mjs';

// The checks around the first start of a package: the database check before it,
// and the wait for its readiness.

/** The time limits in milliseconds. */
export const launcherTimes = Object.freeze({
  // The wait between two database checks, the limit of one check and of all of them.
  databaseRetry: 5_000, databaseAttempt: 60_000, databaseLimit: 5 * 60_000,
  // The wait between two readiness requests, the limit of one request and of all of them.
  readyRetry: 1_000, readyAttempt: 5_000, readyLimit: 180_000,
  // After SIGTERM, a package that did not become ready has this time to end.
  stopLimit: 30_000,
});

/** Runs `selfhost.mjs migrate --check` of the tree once, with at most `limit` milliseconds. */
async function runCheck({ directory, env, processes, limit }) {
  const { child, closed } = processes.start(process.execPath, ['scripts/selfhost.mjs', 'migrate', '--check'], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', problem = '';
  child.stdout?.on('data', chunk => { output = (output + chunk).slice(-1024 * 1024); });
  child.stderr?.on('data', chunk => { problem = (problem + chunk).slice(-500); });
  const timer = setTimeout(() => child.kill('SIGKILL'), limit);
  try {
    const result = await closed;
    return { code: exitCodeOf(result), output, problem: result.error?.message ?? problem.trim() };
  } finally { clearTimeout(timer); }
}

/**
 * What the database needs for this tree: `none`, `pending` (a migration of the
 * tree is missing) or `unanswered` (no answer within the limit). Exit code 4
 * also has pending migrations when the output lists them.
 * @param {{ directory: string, version: string, env: any, processes: ReturnType<typeof import('./child.mjs').createProcesses>, times: typeof launcherTimes, log: (line: string) => void }} input
 * @returns {Promise<'none' | 'pending' | 'unanswered'>}
 */
export async function checkMigrations({ directory, version, env, processes, times, log }) {
  const deadline = Date.now() + times.databaseLimit;
  for (let attempt = 1; ; attempt++) {
    const limit = Math.max(1, Math.min(times.databaseAttempt, deadline - Date.now()));
    const { code, output, problem } = await runCheck({ directory, env, processes, limit });
    if (processes.requested) throw new StopRequested(processes.requested);
    if (code === 0) return 'none';
    if (code === 3) return 'pending';
    if (code === 4) {
      try { return JSON.parse(output).pending.length ? 'pending' : 'none'; } catch { return 'pending'; }
    }
    if (attempt === 1) log(`The database check of version ${version} has no result yet (${JSON.stringify(problem || `exit code ${code}`)}). The launcher tries again for at most ${Math.round(times.databaseLimit / 1000)} seconds.`);
    if (Date.now() + times.databaseRetry >= deadline) return 'unanswered';
    await wait(times.databaseRetry, processes.stopped);
    if (processes.requested) throw new StopRequested(processes.requested);
  }
}

/** Whether the app on this port answers its readiness check with 200. Never rejects. */
export function isReady(port, limit) {
  return new Promise(resolve => {
    const request = http.get({ host: '127.0.0.1', port, path: '/api/health/ready', agent: false, signal: AbortSignal.timeout(limit) }, response => {
      response.on('error', () => {}).resume();
      resolve(response.statusCode === 200);
    });
    request.on('error', () => resolve(false));
  });
}

/**
 * Waits for the first of: the app is `ready`, it `ended`, the `timeout` is
 * over, or a stop signal arrived (`stopped`).
 * @param {{ app: { exited: Promise<any> }, port: number, processes: ReturnType<typeof import('./child.mjs').createProcesses>, times: typeof launcherTimes }} input
 * @returns {Promise<'ready' | 'ended' | 'timeout' | 'stopped'>}
 */
export async function waitUntilReady({ app, port, processes, times }) {
  const deadline = Date.now() + times.readyLimit, end = new AbortController();
  let ended = false;
  app.exited.then(() => { ended = true; end.abort(); });
  const either = AbortSignal.any([end.signal, processes.stopped]);
  for (;;) {
    const ready = await isReady(port, Math.max(1, Math.min(times.readyAttempt, deadline - Date.now())));
    if (processes.requested) return 'stopped';
    if (ended) return 'ended';
    if (ready) return 'ready';
    if (Date.now() >= deadline) return 'timeout';
    await wait(Math.max(1, Math.min(times.readyRetry, deadline - Date.now())), either);
  }
}
