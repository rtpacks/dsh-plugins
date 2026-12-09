export const CLIENT_PATH = '/__dsh_cluster_client';

export interface Config {
  members: string[];
  connectTimeoutMs?: number;
  heartbeatMs?: number;
  maxSocketBytes?: number;
}

export type ResolvedConfig = Required<Config>;

export function memberUrl(input: unknown): string {
  if (typeof input !== 'string') throw new Error('member must be an HTTP(S) origin');
  const url = new URL(input);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('member must be an HTTP(S) origin without credentials or a path');
  return url.origin;
}

export function resolveConfig(input: Config): ResolvedConfig {
  if (!input || !Array.isArray(input.members) || !input.members.length)
    throw new Error('members must contain at least one worker address');
  const config: ResolvedConfig = {
    members: [...new Set(input.members.map(memberUrl))],
    connectTimeoutMs: input.connectTimeoutMs ?? 3000,
    heartbeatMs: input.heartbeatMs ?? 5000,
    maxSocketBytes: input.maxSocketBytes ?? 8 * 1024 * 1024,
  };
  for (const key of ['connectTimeoutMs', 'heartbeatMs', 'maxSocketBytes'] as const)
    if (!Number.isSafeInteger(config[key]) || config[key] <= 0 || config[key] > 2_147_483_647)
      throw new Error(`${key} must be a positive integer <= 2147483647`);
  return config;
}
