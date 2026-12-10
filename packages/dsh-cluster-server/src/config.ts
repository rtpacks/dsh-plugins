import { mkdir, open } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import { resolveConfig, type Config, type ClusterProvider } from 'dsh-cluster-coordinator';

export type Patch = Record<string, unknown>;
export type CoordinatorConnection = ClusterProvider & { connect(): Promise<void> };
/** Backend-specific packages and patches belong to the deployment, not this bundle. */
export interface WorkerConfig {
  home: string;
  nativePort: number;
  profile?: string;
  cluster: Config;
  sessionBackend?: { packages: string[]; patches: Patch[] };
  createProvider?: (ctx: Context) => CoordinatorConnection;
}
const require = createRequire(import.meta.url);
export const cli = resolve(dirname(require.resolve('@deepseek-ai/dsh/package.json')), 'lib/bin.js');

export function resolveWorkerConfig(input: WorkerConfig): WorkerConfig {
  if (
    !input ||
    !input.home ||
    !Number.isInteger(input.nativePort) ||
    input.nativePort < 1 ||
    input.nativePort > 65535
  )
    throw new Error('home and nativePort (1..65535) are required');
  if (input.profile !== undefined && !/^[\w.-]+$/.test(input.profile))
    throw new Error('Invalid profile name');
  const cluster = resolveConfig(input.cluster);
  if (cluster.listenPort === input.nativePort)
    throw new Error('nativePort and cluster listenPort must differ');
  if (cluster.provider === 'external' && !input.createProvider)
    throw new Error('External coordination requires createProvider');
  if (
    input.sessionBackend &&
    (!Array.isArray(input.sessionBackend.packages) ||
      !input.sessionBackend.packages.every((name) => typeof name === 'string') ||
      !Array.isArray(input.sessionBackend.patches))
  )
    throw new Error('sessionBackend requires packages and patches arrays');
  return {
    ...input,
    home: resolve(input.home),
    cluster: {
      ...input.cluster,
      workspaceRoot: resolve(
        input.cluster.workspaceRoot ?? resolve(input.home, 'cluster-workspaces'),
      ),
    },
  };
}
export async function loadConfig(file = 'config/worker.ts'): Promise<WorkerConfig> {
  const { default: input } = (await import(pathToFileURL(resolve(file)).href)) as {
    default: WorkerConfig;
  };
  return resolveWorkerConfig(input);
}
export async function writePatch(config: WorkerConfig): Promise<string> {
  await mkdir(config.home, { recursive: true, mode: 0o700 });
  const patch = resolve(config.home, 'worker.patch.yml');
  const rows = [
    ...(config.sessionBackend?.patches ?? []),
    { id: 'dsh-cluster-coordinator', disabled: false, config: config.cluster },
    {
      insert: [
        {
          id: 'dsh-cluster-worker-identity',
          name: import.meta.resolve('dsh-cluster-server/worker-identity'),
        },
      ],
    },
  ];
  // JSON is valid YAML; do not put database credentials in argv or logs.
  await using file = await open(patch, 'w', 0o600);
  await file.chmod(0o600);
  await file.writeFile(JSON.stringify(rows, null, 2));
  return patch;
}
