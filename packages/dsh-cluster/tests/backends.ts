import pg from 'pg';
import { PGClusterProvider } from '../src/providers/pg.ts';
import { RedisClusterProvider } from '../src/providers/redis.ts';
import { startPostgres, startRedis } from './helpers.ts';
import type { ProviderTestBackend } from './provider-contract.ts';

export async function redisBackend(): Promise<ProviderTestBackend> {
  const redis = await startRedis();
  const namespaces = new Set<string>();
  return {
    create: async (ctx, namespace) => {
      namespaces.add(namespace);
      const provider = new RedisClusterProvider(ctx, { url: redis.url, namespace });
      await provider.connect();
      return provider;
    },
    install: (ctx, namespace) => {
      namespaces.add(namespace);
      ctx.plugin(RedisClusterProvider, { url: redis.url, namespace });
    },
    stop: async () => {
      const { createClient } = await import('redis');
      const client = createClient({ url: redis.url, socket: { reconnectStrategy: false } });
      client.on('error', () => {});
      try {
        await client.connect();
        const keys = [...namespaces].flatMap((namespace) =>
          ['nodes', 'sessions', 'fenced', 'active'].map((name) => `{${namespace}}:${name}`),
        );
        if (keys.length) await client.del(keys);
      } finally {
        if (client.isOpen) client.destroy();
        await redis.stop();
      }
    },
  };
}

export async function pgBackend(): Promise<ProviderTestBackend> {
  const database = await startPostgres();
  const namespaces = new Set<string>();
  return {
    create: async (ctx, namespace) => {
      namespaces.add(namespace);
      const provider = new PGClusterProvider(ctx, { url: database.url, namespace });
      await provider.connect();
      return provider;
    },
    install: (ctx, namespace) => {
      namespaces.add(namespace);
      ctx.plugin(PGClusterProvider, { url: database.url, namespace });
    },
    stop: async () => {
      const pool = new pg.Pool({ connectionString: database.url });
      try {
        if (namespaces.size)
          for (const table of ['dsh_cluster_sessions', 'dsh_cluster_nodes', 'dsh_cluster_fenced']) {
            await pool.query(`DELETE FROM ${table} WHERE namespace=ANY($1::text[])`, [
              [...namespaces],
            ]);
          }
      } finally {
        await pool.end();
        await database.stop();
      }
    },
  };
}
