import { spawn } from 'node:child_process';
import { constants } from 'node:os';

// Child processes of the launcher and of the dispatch. Every child gets the
// stop signals of its parent, also when the parent is process 1 of the
// container: there, a signal without a handler does nothing.

/** The command of the app, in /app and in an extracted package. */
export const appArguments = ['--import', './runtime/startup.mjs', 'server.js'];

/** The exit code of an ended process: its own, or 128 and the signal number, as a shell reports it. */
export const exitCodeOf = ({ code, signal }) => code ?? 128 + (constants.signals[signal] ?? 0);

/**
 * Collects SIGTERM and SIGINT of this process and sends them to the running
 * children. `requested` is the first signal, or null. After it, start refuses
 * every new child, and `stopped` ends the waits.
 * @param {NodeJS.EventEmitter} [source] the process
 */
export function createProcesses(source = process) {
  const running = new Set(), abort = new AbortController();
  let requested = null;
  const handlers = ['SIGTERM', 'SIGINT'].map(signal => [signal, () => {
    requested ??= signal;
    abort.abort();
    for (const child of running) child.kill(signal);
  }]);
  for (const [signal, handler] of handlers) source.on(signal, handler);
  return {
    get requested() { return requested; },
    /** Aborted by the first stop signal. */
    stopped: abort.signal,
    /** Removes the signal handlers. */
    close() { for (const [signal, handler] of handlers) source.off(signal, handler); },
    /**
     * Starts a child. `exited` resolves with its code or signal, `closed` later,
     * when its output is complete too. A child that cannot start has the code 1
     * and an `error`.
     * @param {string} command
     * @param {string[]} args
     * @param {import('node:child_process').SpawnOptions} options
     */
    start(command, args, options) {
      if (requested) throw new StopRequested(requested);
      const child = spawn(command, args, { windowsHide: true, ...options });
      running.add(child);
      const ended = event => new Promise(resolve => {
        // Without a process id it never started; a later error, for example of a kill, is no end.
        child.on('error', error => { if (child.pid === undefined) resolve({ code: 1, signal: null, error }); });
        child.once(event, (code, signal) => resolve({ code, signal }));
      });
      // The app counts as ended at exit: a process that it left behind can keep its output open.
      return { child, exited: ended('exit').finally(() => running.delete(child)), closed: ended('close') };
    },
  };
}

/** The process got a stop signal: nothing new starts. */
export class StopRequested extends Error {
  constructor(signal) {
    super(`Stopped by ${signal}.`);
    this.name = 'StopRequested';
    this.signal = signal;
  }
}

/** Waits for the time, or less when the signal is aborted. */
export function wait(milliseconds, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, milliseconds);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Stops a child: SIGTERM, then SIGKILL after the time limit. */
export async function stopChild({ child, exited }, limit) {
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), limit);
  try { return await exited; } finally { clearTimeout(timer); }
}
