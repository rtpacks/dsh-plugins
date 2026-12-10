import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export interface Identity {
  nodeId: string;
  instanceId: string;
}
export interface SupervisorOptions {
  command: string;
  args: string[];
  spawnOptions?: SpawnOptions;
  onSpawn?: (child: ChildProcess) => void;
  identify: () => Promise<Identity | undefined>;
  confirm: (identity: Identity) => Promise<void>;
  onReady?: (child: ChildProcess, identity: Identity) => void;
  signal?: AbortSignal;
}
function groupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}
/** Own one Linux process group. Expiry is never used as proof that the process stopped. */
export async function supervise(options: SupervisorOptions): Promise<void> {
  if (process.platform !== 'linux')
    throw new Error('Worker process-group supervision currently requires Linux');
  options.signal?.throwIfAborted();
  const child = spawn(options.command, options.args, {
    ...options.spawnOptions,
    detached: true,
  });
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  // Attach immediately, including failures before identify() finishes.
  void exited.catch(() => {});
  let identity: Identity | undefined;
  let shutdownTimer: NodeJS.Timeout | undefined;
  const shutdown = (): void => {
    if (!child.pid) return;
    signalGroup(child.pid, 'SIGTERM');
    shutdownTimer ??= setTimeout(() => signalGroup(child.pid!, 'SIGKILL'), 5000);
    shutdownTimer.unref();
  };
  options.signal?.addEventListener('abort', shutdown, { once: true });
  if (options.signal?.aborted) shutdown();
  try {
    options.onSpawn?.(child);
    const deadline = Date.now() + 90_000;
    while (child.exitCode === null && child.signalCode === null && !options.signal?.aborted) {
      identity = await options.identify();
      if (identity) break;
      if (Date.now() > deadline) throw new Error('Worker startup timed out');
      await delay(100);
    }
    if (identity) options.onReady?.(child, identity);
    const result = await exited;
    if (shutdownTimer) clearTimeout(shutdownTimer);
    if (child.pid) {
      // The main process exited; terminate and wait for the rest of its process group.
      signalGroup(child.pid, 'SIGKILL');
      const deadline = Date.now() + 5000;
      while (groupExists(child.pid) && Date.now() < deadline) await delay(50);
      if (groupExists(child.pid))
        throw new Error('Worker descendants remain; fencing has not been confirmed');
    }
    if (identity) await options.confirm(identity);
    if (!options.signal?.aborted && (result.code !== 0 || result.signal))
      throw new Error(
        `Worker stopped (${result.signal ?? result.code}); ${identity ? 'confirmed exit recorded' : 'no worker identity captured'}`,
      );
  } finally {
    if (shutdownTimer) clearTimeout(shutdownTimer);
    options.signal?.removeEventListener('abort', shutdown);
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      signalGroup(child.pid, 'SIGKILL');
      await exited.catch(() => {});
    }
  }
}
