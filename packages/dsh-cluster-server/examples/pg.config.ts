import type { WorkerConfig } from 'dsh-cluster-server';

// Copy to your deployment config; all workers use the same database and secret.
const databaseUrl = 'postgresql://user:password@127.0.0.1:5432/dsh';
export default {
  home: '.dsh',
  nativePort: 3080,
  cluster: {
    provider: 'pg',
    pg: { url: databaseUrl },
    nodeId: 'A',
    advertiseUrl: 'http://127.0.0.1:3081',
    listenHost: '127.0.0.1',
    listenPort: 3081,
    secret: 'replace-with-the-same-random-secret-on-all-workers',
    sharedPersistence: true,
    idleMs: 1800000,
  },
  sessionBackend: {
    packages: ['@morlay/better-session@0.1.14'],
    patches: [{ id: 'session-rdb', config: { type: 'postgres', connectionString: databaseUrl } }],
  },
} satisfies WorkerConfig;
