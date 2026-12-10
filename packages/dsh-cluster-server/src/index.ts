export { setupWorker } from './setup.ts';
export { startWorker } from './start.ts';
export { resolveWorkerConfig, loadConfig } from './config.ts';
export type { WorkerConfig, Patch, CoordinatorConnection } from './config.ts';
export { supervise } from './supervisor.ts';
export type { Identity, SupervisorOptions } from './supervisor.ts';
import { loadConfig } from './config.ts';
import { setupWorker } from './setup.ts';
import { startWorker } from './start.ts';

export async function runCli(args = process.argv.slice(2)): Promise<void> {
  const [command, file = 'config/worker.ts'] = args;
  if (!['setup', 'start'].includes(command ?? '') || args.length > 2)
    throw new Error('Usage: dsh-cluster-server <setup|start> [config.ts]');
  const config = await loadConfig(file);
  if (command === 'setup') await setupWorker(config);
  else await startWorker(config);
}
