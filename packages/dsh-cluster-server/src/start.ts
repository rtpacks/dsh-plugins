import { Context } from '@deepseek-ai/cordis';
import { PGClusterProvider, RedisClusterProvider } from 'dsh-cluster-coordinator';
import { cli, writePatch, type WorkerConfig } from './config.ts';
import { supervise, type Identity } from './supervisor.ts';

export async function startWorker(config: WorkerConfig): Promise<void> {
  const patch = await writePatch(config);
  const controller = new AbortController();
  const shutdown = (): void => controller.abort();
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  const ctx = new Context();
  const provider =
    config.cluster.provider === 'external'
      ? config.createProvider!(ctx)
      : config.cluster.provider === 'pg'
        ? new PGClusterProvider(ctx, config.cluster.pg!)
        : new RedisClusterProvider(ctx, config.cluster.redis!);
  try {
    await provider.connect();
    let identity: Identity | undefined;
    await supervise({
      command: process.execPath,
      args: [
        cli,
        '--profile',
        config.profile ?? 'web',
        '--patch',
        patch,
        '--host',
        '127.0.0.1',
        '--port',
        String(config.nativePort),
        '--no-open',
      ],
      spawnOptions: {
        env: { ...process.env, DSH_HOME: config.home },
        stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      },
      signal: controller.signal,
      onSpawn: (child) =>
        child.on('message', (message: unknown) => {
          if (typeof message !== 'object' || message === null) return;
          const data = message as Record<string, unknown>;
          if (data.type !== 'dsh-cluster-worker-ready') return;
          if (data.nodeId !== config.cluster.nodeId || typeof data.instanceId !== 'string') return;
          identity ??= {
            nodeId: data.nodeId,
            instanceId: data.instanceId,
          } as Identity;
        }),
      identify: async () => {
        if (!identity) return undefined;
        const host =
          config.cluster.listenHost && config.cluster.listenHost !== '0.0.0.0'
            ? config.cluster.listenHost
            : '127.0.0.1';
        const response = await fetch(
          `http://${host}:${config.cluster.listenPort ?? 3081}/cluster/health`,
          {
            signal: AbortSignal.timeout(500),
          },
        ).catch(() => undefined);
        if (!response?.ok) return undefined;
        const health = (await response.json()) as Identity;
        return health.instanceId === identity.instanceId && health.nodeId === identity.nodeId
          ? identity
          : undefined;
      },
      onReady: (child, identity) =>
        console.log(`Worker ${identity.nodeId} ready, PID ${child.pid}`),
      confirm: async (identity) => {
        await provider.fenceNode(identity.nodeId, identity.instanceId);
        console.log(`Worker ${identity.nodeId} exit confirmed`);
      },
    });
  } finally {
    process.removeListener('SIGTERM', shutdown);
    process.removeListener('SIGINT', shutdown);
    await provider.close();
  }
}
