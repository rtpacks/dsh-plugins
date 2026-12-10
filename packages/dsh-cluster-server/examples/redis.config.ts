import pg from './pg.config.ts';
import type { Config } from 'dsh-cluster-coordinator';
import type { WorkerConfig } from 'dsh-cluster-server';

// Redis coordinates the cluster; the PG session backend is independently selected.
const cluster: Config = { ...pg.cluster };
delete cluster.pg;
export default {
  ...pg,
  cluster: { ...cluster, provider: 'redis', redis: { url: 'redis://127.0.0.1:6379' } },
} satisfies WorkerConfig;
