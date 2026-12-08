// Test composition: install a coordinator independently of the Cluster plugin.
import { PGClusterProvider, RedisClusterProvider } from '../lib/index.js';
import type { PGConfig, RedisConfig } from '../lib/index.js';
import type { Context } from '@deepseek-ai/cordis';

type Config = { provider: 'pg'; config: PGConfig } | { provider: 'redis'; config: RedisConfig };

export function apply(ctx: Context, config: Config): void {
  if (config.provider === 'pg') ctx.plugin(PGClusterProvider, config.config);
  else ctx.plugin(RedisClusterProvider, config.config);
}
