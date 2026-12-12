import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-host-webserver';
import type { WebEntryUrl } from '@deepseek-ai/dsh-host-webserver';
import type {} from '@deepseek-ai/dsh-client-connection';
import { Cluster } from './cluster.ts';
import { resolveConfig, type Config } from './config.ts';
import { DshRuntime } from './dsh.ts';
import { RedisClusterProvider } from './providers/redis.ts';
import { PGClusterProvider } from './providers/pg.ts';
import { ClusterTransport } from './transport.ts';

export { Cluster } from './cluster.ts';
export type { ClusterRuntime, SessionOpenOptions } from './cluster.ts';
export { ClusterProvider, ClusterError, sameOwner } from './provider.ts';
export type { ClusterNode, SessionOwnership } from './provider.ts';
export { RedisClusterProvider } from './providers/redis.ts';
export type { RedisConfig } from './providers/redis.ts';
export { PGClusterProvider, PG_CLUSTER_SCHEMA_SQL } from './providers/pg.ts';
export type { PGConfig } from './providers/pg.ts';
export { resolveConfig } from './config.ts';
export type { Config, ListenAddress, ResolvedConfig, SessionAffinity } from './config.ts';
export { DshRuntime } from './dsh.ts';
export { ClusterTransport } from './transport.ts';

export const name = 'dsh-cluster-mesh';
export const inject = [
  'webServer',
  'connection',
  'agents',
  'sessions',
  'sessionPersistence',
  'agentDefaultModel',
  'typertGateway',
  'typert',
];

/** Compose the cluster mesh, an owned DSH lifecycle adapter and the cluster ingress. */
export function apply(ctx: Context, input: Config): void {
  const config = resolveConfig(input);
  if (config.provider === 'external') {
    ctx.inject(['clusterProvider'], (providerCtx) => {
      mount(providerCtx, config);
    });
  } else mount(ctx, config);
}

function mount(ctx: Context, config: ReturnType<typeof resolveConfig>): void {
  ctx.effect(async () => {
    let provider: RedisClusterProvider | PGClusterProvider | undefined;
    let cluster: Cluster | undefined;
    let transport: ClusterTransport | undefined;
    const close = async (): Promise<void> => {
      const errors: unknown[] = [];
      for (const cleanup of [
        () => transport?.close(),
        () => cluster?.close(),
        () => provider?.close(),
      ]) {
        try {
          await cleanup();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, 'dsh-cluster cleanup failed');
    };
    try {
      if (config.provider !== 'external') {
        if (ctx.get('clusterProvider'))
          throw new Error('clusterProvider already exists; select provider: external to use it');
        provider =
          config.provider === 'pg'
            ? new PGClusterProvider(ctx, config.pg!)
            : new RedisClusterProvider(ctx, config.redis!);
        await provider.connect();
      } else if (!ctx.get('clusterProvider'))
        throw new Error('provider: external requires an injected clusterProvider');
      const runtime = new DshRuntime(ctx, config);
      cluster = new Cluster(ctx, config, runtime);
      runtime.bind(cluster);
      await cluster.start();
      let credential: Promise<string> | undefined;
      transport = new ClusterTransport(cluster, config, {
        origin: () => ctx.webServer.getOrigin(),
        descriptor: (endpoint) => ctx.typert.local.get(endpoint),
        cookie: () =>
          (credential ??= (async () => {
            const entries: WebEntryUrl[] = [];
            const origin = ctx.webServer.getOrigin();
            ctx.emit(ctx.webServer, 'webserver/entry-url', origin, entries);
            const entry = entries.find(
              (entry) => new URL(entry.url).origin === new URL(origin).origin,
            );
            if (!entry)
              throw new Error('DSH authentication provider did not supply a local entry URL');
            const response = await fetch(entry.url, {
              redirect: 'manual',
              signal: AbortSignal.timeout(config.requestTimeoutMs),
            });
            const cookie = response.headers
              .getSetCookie()
              .map((value) => value.split(';')[0])
              .join('; ');
            if (response.status !== 303 || !cookie)
              throw new Error('DSH native credential exchange failed');
            return cookie;
          })().catch((error: unknown) => {
            credential = undefined;
            throw error;
          })),
      });
      await transport.listen();
      ctx.logger.info(
        `dsh-cluster ${config.nodeId} listening on ${config.listen.host}:${transport.port}`,
      );
      return close;
    } catch (error) {
      await close().catch((cleanup: unknown) => ctx.logger.error(cleanup));
      throw error;
    }
  }, 'dsh-cluster listeners and coordination');
}
