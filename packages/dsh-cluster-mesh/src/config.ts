import { resolve } from 'node:path';
import type { RedisConfig } from './providers/redis.ts';
import type { PGConfig } from './providers/pg.ts';

export type SessionAffinity = 'pinned' | 'migratable';

export interface ListenAddress {
  host: string;
  port: number;
}

export interface Config {
  provider?: 'redis' | 'pg' | 'external';
  redis?: RedisConfig;
  pg?: PGConfig;
  nodeId: string;
  /** Node-reachable cluster URL, e.g. http://node-a.internal:3081. */
  nodeUrl: string;
  /** Shared node-to-node HMAC key, at least 32 bytes. */
  secret: string;
  /** Local bind address: host (e.g. '0.0.0.0') or host:port (e.g. '0.0.0.0:3081'). Defaults to 127.0.0.1 with nodeUrl's port. */
  listen?: string;
  allowedOrigins?: string[];
  /** How long a reported heartbeat remains valid. */
  heartbeatTtlMs?: number;
  /** Node heartbeat reporting interval. */
  heartbeatMs?: number;
  /** Keep an idle session's assignment for this long after execution ends. */
  sessionAffinityMs?: number;
  maxSessions?: number;
  maxRuns?: number;
  workspaceRoot?: string;
  requestTimeoutMs?: number;
  maxBodyBytes?: number;
  maxSocketBytes?: number;
  maxStreams?: number;
  /**
   * 'migratable' (default) allows idle release and cross-node takeover when persistence/resources support restore.
   * 'pinned' keeps each Session on its initial execution node.
   */
  sessionAffinity?: SessionAffinity;
}

export interface ResolvedConfig extends Required<Omit<Config, 'redis' | 'pg' | 'listen'>> {
  redis: RedisConfig | undefined;
  pg: PGConfig | undefined;
  listen: ListenAddress;
}

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`invalid listen port: ${raw}`);
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw new Error('listen port must be between 1 and 65535');
  return port;
}

function parseListen(input: string | undefined, url: URL): ListenAddress {
  const defaultPort = url.port ? parsePort(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (input === undefined) return { host: '127.0.0.1', port: defaultPort };
  if (typeof input !== 'string' || !input || /[\s/]/.test(input) || input.includes('://'))
    throw new Error('listen must be a host or host:port (e.g. 0.0.0.0 or 0.0.0.0:3081)');
  if (input.startsWith('[')) {
    const end = input.indexOf(']');
    if (end <= 1) throw new Error(`invalid IPv6 listen address: ${input}`);
    const host = input.slice(1, end);
    const rest = input.slice(end + 1);
    if (!rest) return { host, port: defaultPort };
    if (!rest.startsWith(':')) throw new Error(`invalid listen address: ${input}`);
    return { host, port: parsePort(rest.slice(1)) };
  }
  const first = input.indexOf(':');
  if (first === -1) return { host: input, port: defaultPort };
  if (input.lastIndexOf(':') !== first) return { host: input, port: defaultPort };
  const host = input.slice(0, first) || '127.0.0.1';
  return { host, port: parsePort(input.slice(first + 1)) };
}

export function resolveConfig(input: Config): ResolvedConfig {
  if (!input || !/^[\w.-]+$/.test(input.nodeId))
    throw new Error('nodeId is required (letters, digits, _, . and -)');
  for (const key of ['leaseMs', 'idleMs', 'probeTimeoutMs']) {
    if (key in input)
      throw new Error(
        `${key} was removed; configure heartbeatMs, heartbeatTtlMs and sessionAffinityMs`,
      );
  }
  const url = new URL(input.nodeUrl);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('nodeUrl must be an HTTP(S) origin');
  if (typeof input.secret !== 'string' || Buffer.byteLength(input.secret) < 32)
    throw new Error('secret must contain at least 32 bytes');
  const listen = parseListen(input.listen, url);
  const config: ResolvedConfig = {
    provider: input.provider ?? 'redis',
    redis: input.redis,
    pg: input.pg,
    nodeId: input.nodeId,
    nodeUrl: url.origin,
    secret: input.secret,
    listen,
    allowedOrigins: input.allowedOrigins ?? [url.origin],
    heartbeatTtlMs: input.heartbeatTtlMs ?? 10_000,
    heartbeatMs: input.heartbeatMs ?? 1000,
    sessionAffinityMs: input.sessionAffinityMs ?? 180_000,
    maxSessions: input.maxSessions ?? 1000,
    maxRuns: input.maxRuns ?? 8,
    workspaceRoot: resolve(
      input.workspaceRoot ?? resolve(process.env.DSH_HOME ?? process.cwd(), 'cluster-workspaces'),
    ),
    requestTimeoutMs: input.requestTimeoutMs ?? 30_000,
    maxBodyBytes: input.maxBodyBytes ?? 4 * 1024 * 1024,
    maxSocketBytes: input.maxSocketBytes ?? 8 * 1024 * 1024,
    maxStreams: input.maxStreams ?? 256,
    sessionAffinity: input.sessionAffinity ?? 'migratable',
  };
  if (!['redis', 'pg', 'external'].includes(config.provider))
    throw new Error(`unknown cluster provider: ${String(config.provider)}`);
  if (!['pinned', 'migratable'].includes(config.sessionAffinity))
    throw new Error(`unknown sessionAffinity: ${String(config.sessionAffinity)}`);
  if (config.provider === 'redis' && !config.redis)
    throw new Error('redis.url is required for provider: redis');
  if (config.provider === 'pg' && !config.pg)
    throw new Error('pg.url is required for provider: pg');
  for (const key of [
    'heartbeatTtlMs',
    'heartbeatMs',
    'sessionAffinityMs',
    'maxSessions',
    'maxRuns',
    'requestTimeoutMs',
    'maxBodyBytes',
    'maxSocketBytes',
    'maxStreams',
  ] as const) {
    if (!Number.isSafeInteger(config[key]) || config[key] <= 0 || config[key] > 2_147_483_647)
      throw new Error(`${key} must be a positive integer <= 2147483647`);
  }
  if (config.heartbeatMs * 3 > config.heartbeatTtlMs)
    throw new Error('heartbeatTtlMs must be at least 3 * heartbeatMs');
  for (const origin of config.allowedOrigins) {
    if (new URL(origin).origin !== origin)
      throw new Error(`allowedOrigins entry must be an origin: ${origin}`);
  }
  return config;
}
