import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cli, type WorkerConfig } from './config.ts';

/** Use DSH's own plugin manager and bundle composition; retain the user's profile patch. */
export async function setupWorker(config: WorkerConfig): Promise<void> {
  const directory = dirname(fileURLToPath(import.meta.resolve('dsh-cluster-server/package.json')));
  const packages = [...(config.sessionBackend?.packages ?? []), `link:${directory}`];
  const child = spawn(
    process.execPath,
    [cli, 'plugin', '--profile', config.profile ?? 'web', 'add', ...packages],
    {
      env: { ...process.env, DSH_HOME: config.home },
      stdio: 'inherit',
    },
  );
  const [code] = await once(child, 'exit');
  if (code !== 0) throw new Error('DSH profile setup failed');
}
