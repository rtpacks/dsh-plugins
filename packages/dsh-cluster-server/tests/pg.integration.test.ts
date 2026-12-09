import { randomUUID } from 'node:crypto';
import { Context } from '@deepseek-ai/cordis';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGClusterProvider } from '../src/providers/pg.ts';
import { pgAvailable, startPostgres } from './helpers.ts';
import { providerContract } from './provider-contract.ts';
import { pgBackend } from './backends.ts';

providerContract('real PostgreSQL coordination and lifecycle', pgAvailable, pgBackend);

describe.skipIf(!pgAvailable)('PostgreSQL transactions and namespace isolation', () => {
  let database: Awaited<ReturnType<typeof startPostgres>>;
  let admin: pg.Pool;
  const namespace = randomUUID();
  const others = `${namespace}-other`;
  const providers: PGClusterProvider[] = [];
  const node = {
    id: 'A',
    instanceId: 'A-process',
    url: 'http://node-a:9100',
    activeRuns: 0,
    maxSessions: 100,
    maxRuns: 4,
  };
  beforeAll(async () => {
    database = await startPostgres();
    admin = new pg.Pool({ connectionString: database.url });
  });
  afterAll(async () => {
    await Promise.all(providers.map((provider) => provider.close()));
    try {
      for (const table of ['dsh_cluster_sessions', 'dsh_cluster_nodes', 'dsh_cluster_fenced'])
        await admin.query(`DELETE FROM ${table} WHERE namespace=ANY($1::text[])`, [
          [namespace, others],
        ]);
    } finally {
      await admin.end();
      await database.stop();
    }
  });
  async function provider(scope: string = namespace) {
    const value = new PGClusterProvider(new Context(), { url: database.url, namespace: scope });
    providers.push(value);
    await value.connect();
    return value;
  }

  it('serializes concurrent first startup and keeps separate namespaces independent', async () => {
    const [a, b] = await Promise.all([provider(), provider(others)]);
    await Promise.all([a.register(node, 30_000), b.register(node, 30_000)]);
    const [first, second] = await Promise.all([
      a.acquire('same-id', ['A'], 30_000),
      b.acquire('same-id', ['A'], 30_000),
    ]);
    expect(first.token).not.toBe(second.token);
    await a.fenceNode(node.id, node.instanceId);
    expect(await a.nodes()).toEqual([]);
    expect(await b.nodes()).toHaveLength(1);
  });

  it('checks expiry after waiting for a row lock, so a blocked heartbeat cannot resurrect a node', async () => {
    const value = await provider();
    const target = { ...node, id: 'blocked', instanceId: 'blocked-process' };
    await value.register(target, 120);
    const blocker = await admin.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        'SELECT 1 FROM dsh_cluster_nodes WHERE namespace=$1 AND node_id=$2 FOR UPDATE',
        [namespace, target.id],
      );
      const heartbeat = value.heartbeat(target, 30_000);
      await blocker.query('SELECT pg_sleep(0.18)');
      await blocker.query('COMMIT');
      expect(await heartbeat).toBeUndefined();
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  });

  it('checks expiry after waiting for the Session lock and never renews an expired writer', async () => {
    const value = await provider();
    const target = { ...node, id: 'session-lock', instanceId: 'session-lock-process' };
    await value.register(target, 30_000);
    const owner = await value.acquire('locked-session', [target.id], 120);
    const blocker = await admin.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        'SELECT 1 FROM dsh_cluster_sessions WHERE namespace=$1 AND session_id=$2 FOR UPDATE',
        [namespace, owner.sessionId],
      );
      const renewal = value.renew(owner, 30_000);
      await blocker.query('SELECT pg_sleep(0.18)');
      await blocker.query('COMMIT');
      expect(await renewal).toBeUndefined();
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  });

  it('honors exact node capacity under competing first claims', async () => {
    const a = await provider();
    const b = await provider();
    const target = { ...node, id: 'one-slot', instanceId: 'one-slot-process', maxSessions: 1 };
    await a.register(target, 30_000);
    const results = await Promise.allSettled([
      a.acquire('first-capacity', [target.id], 30_000),
      b.acquire('second-capacity', [target.id], 30_000),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason.code).toBe('no-node-capacity');
  });
});
