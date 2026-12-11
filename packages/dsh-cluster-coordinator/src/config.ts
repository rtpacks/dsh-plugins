import { resolve } from 'node:path';
import type { RedisConfig } from './providers/redis.ts';
import type { PGConfig } from './providers/pg.ts';

export interface Config {
  provider?: 'redis' | 'pg' | 'external';
  redis?: RedisConfig;
  pg?: PGConfig;
  nodeId: string;
  /** Node-reachable cluster listener, e.g. http://node-a:3081. */
  advertiseUrl: string;
  /** Shared node-to-node HMAC key, at least 32 bytes. */
  secret: string;
  listenHost?: string;
  listenPort?: number;
  allowedOrigins?: string[];
  leaseMs?: number;
  heartbeatMs?: number;
  idleMs?: number;
  maxSessions?: number;
  maxRuns?: number;
  workspaceRoot?: string;
  requestTimeoutMs?: number;
  probeTimeoutMs?: number;
  maxBodyBytes?: number;
  maxSocketBytes?: number;
  maxStreams?: number;
  /** Set only when the configured DSH persistence/resources support cross-node restore. */
  sharedPersistence?: boolean;
}

export interface ResolvedConfig extends Required<Omit<Config, 'redis' | 'pg'>> {
  redis: RedisConfig | undefined;
  pg: PGConfig | undefined;
}

export function resolveConfig(input: Config): ResolvedConfig {
  if (!input || !/^[\w.-]+$/.test(input.nodeId))
    throw new Error('nodeId is required (letters, digits, _, . and -)');
  const url = new URL(input.advertiseUrl);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('advertiseUrl must be an HTTP(S) origin');
  if (typeof input.secret !== 'string' || Buffer.byteLength(input.secret) < 32)
    throw new Error('secret must contain at least 32 bytes');
  const config: ResolvedConfig = {
    provider: input.provider ?? 'redis',
    redis: input.redis,
    pg: input.pg,
    nodeId: input.nodeId,
    advertiseUrl: url.origin,
    secret: input.secret,
    listenHost: input.listenHost ?? '127.0.0.1',
    listenPort: input.listenPort ?? 3081,
    allowedOrigins: input.allowedOrigins ?? [url.origin],
    leaseMs: input.leaseMs ?? 30_000,
    heartbeatMs: input.heartbeatMs ?? 5000,
    idleMs: input.idleMs ?? 30 * 60_000,
    maxSessions: input.maxSessions ?? 1000,
    maxRuns: input.maxRuns ?? 8,
    workspaceRoot: resolve(
      input.workspaceRoot ?? resolve(process.env.DSH_HOME ?? process.cwd(), 'cluster-workspaces'),
    ),
    requestTimeoutMs: input.requestTimeoutMs ?? 30_000,
    probeTimeoutMs: input.probeTimeoutMs ?? 1000,
    maxBodyBytes: input.maxBodyBytes ?? 4 * 1024 * 1024,
    maxSocketBytes: input.maxSocketBytes ?? 8 * 1024 * 1024,
    maxStreams: input.maxStreams ?? 256,
    sharedPersistence: input.sharedPersistence ?? false,
  };
  if (!['redis', 'pg', 'external'].includes(config.provider))
    throw new Error(`unknown cluster provider: ${String(config.provider)}`);
  if (config.provider === 'redis' && !config.redis)
    throw new Error('redis.url is required for provider: redis');
  if (config.provider === 'pg' && !config.pg)
    throw new Error('pg.url is required for provider: pg');
  for (const key of [
    'leaseMs',
    'heartbeatMs',
    'idleMs',
    'maxSessions',
    'maxRuns',
    'requestTimeoutMs',
    'probeTimeoutMs',
    'maxBodyBytes',
    'maxSocketBytes',
    'maxStreams',
  ] as const) {
    if (!Number.isSafeInteger(config[key]) || config[key] <= 0 || config[key] > 2_147_483_647)
      throw new Error(`${key} must be a positive integer <= 2147483647`);
  }
  if (
    !Number.isSafeInteger(config.listenPort) ||
    config.listenPort < 1 ||
    config.listenPort > 65535
  )
    throw new Error('listenPort must be between 1 and 65535');
  if (config.heartbeatMs * 3 > config.leaseMs)
    throw new Error('leaseMs must be at least 3 * heartbeatMs');
  for (const origin of config.allowedOrigins) {
    if (new URL(origin).origin !== origin)
      throw new Error(`allowedOrigins entry must be an origin: ${origin}`);
  }
  return config;
}
