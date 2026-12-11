import { randomUUID } from 'node:crypto';
import { Service, type Context } from '@deepseek-ai/cordis';
import pg, { type PoolClient } from 'pg';
import {
  ClusterError,
  ClusterProvider,
  type ClusterNode,
  type SessionOwnership,
} from '../provider.ts';

export interface PGConfig {
  url: string;
  namespace?: string;
  maxConnections?: number;
  connectTimeoutMs?: number;
  queryTimeoutMs?: number;
}

/** Dedicated coordination tables; namespaces share the schema but never ownership records. */
export const PG_CLUSTER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS dsh_cluster_nodes (
  namespace text NOT NULL, node_id text NOT NULL, instance_id text NOT NULL,
  url text NOT NULL, max_sessions integer NOT NULL CHECK (max_sessions > 0),
  max_runs integer NOT NULL CHECK (max_runs > 0), active_runs integer NOT NULL CHECK (active_runs >= 0),
  expires_at timestamptz NOT NULL, PRIMARY KEY (namespace, node_id)
);
CREATE TABLE IF NOT EXISTS dsh_cluster_sessions (
  namespace text NOT NULL, session_id text NOT NULL, node_id text NOT NULL,
  instance_id text NOT NULL, generation bigint NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
  token text NOT NULL, phase text NOT NULL CHECK (phase IN ('reserved','active','draining','released')),
  lease_until timestamptz NOT NULL, PRIMARY KEY (namespace, session_id)
);
CREATE INDEX IF NOT EXISTS dsh_cluster_sessions_live
  ON dsh_cluster_sessions (namespace, instance_id, lease_until) WHERE phase <> 'released';
CREATE TABLE IF NOT EXISTS dsh_cluster_fenced (
  namespace text NOT NULL, instance_id text NOT NULL, node_id text NOT NULL,
  PRIMARY KEY (namespace, instance_id)
);
`;

const nodeColumns = (
  alias: string,
) => `${alias}.node_id AS id, ${alias}.instance_id AS "instanceId", ${alias}.url,
 ${alias}.max_sessions AS "maxSessions", ${alias}.max_runs AS "maxRuns", ${alias}.active_runs AS "activeRuns",
 floor(extract(epoch FROM ${alias}.expires_at)*1000)::double precision AS "expiresAt"`;
const ownerColumns = (
  alias: string,
) => `${alias}.session_id AS "sessionId", ${alias}.node_id AS "nodeId",
 ${alias}.instance_id AS "instanceId", ${alias}.generation::double precision AS generation, ${alias}.token, ${alias}.phase,
 floor(extract(epoch FROM ${alias}.lease_until)*1000)::double precision AS "leaseUntil"`;

/** PostgreSQL coordinator. Placement uses an exclusive namespace lock; renewals share it. */
export class PGClusterProvider extends ClusterProvider {
  private readonly pool: pg.Pool;
  private readonly namespace: string;
  private readonly lockKey: string;
  private connecting: Promise<void> | undefined;
  private closed = false;

  constructor(ctx: Context, config: PGConfig) {
    super(ctx);
    if (!/^postgres(?:ql)?:\/\//.test(config.url))
      throw new Error('pg.url must be a postgres:// or postgresql:// URL');
    this.namespace = config.namespace ?? 'dsh-cluster';
    if (!/^[\w.-]+$/.test(this.namespace))
      throw new Error('pg.namespace accepts letters, digits, _, . and -');
    this.lockKey = `dsh-cluster:${this.namespace}`;
    const max = config.maxConnections ?? 10;
    const connectTimeout = config.connectTimeoutMs ?? 5000;
    const queryTimeout = config.queryTimeoutMs ?? 5000;
    for (const [field, value] of Object.entries({
      maxConnections: max,
      connectTimeoutMs: connectTimeout,
      queryTimeoutMs: queryTimeout,
    })) {
      if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647)
        throw new Error(`pg.${field} must be a positive integer <= 2147483647`);
    }
    this.pool = new pg.Pool({
      connectionString: config.url,
      max,
      connectionTimeoutMillis: connectTimeout,
      statement_timeout: queryTimeout,
      lock_timeout: queryTimeout,
      idle_in_transaction_session_timeout: queryTimeout,
    });
    this.pool.on('error', (error: Error) =>
      ctx.logger.warn(`cluster PostgreSQL: ${error.message}`),
    );
  }

  /** Idempotent schema initialization, serialized even when several nodes start together. */
  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('PGClusterProvider is closed'));
    this.connecting ??= this.initialize().catch((error: unknown) => {
      this.connecting = undefined;
      throw error;
    });
    return this.connecting;
  }

  protected async [Service.init](): Promise<void> {
    this.ctx.effect(() => () => this.close(), 'cluster PostgreSQL connection pool');
    await this.connect();
  }

  private async initialize(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('dsh-cluster:schema:v1',0))",
      );
      await client.query(PG_CLUSTER_SCHEMA_SQL);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async transaction<T>(
    exclusive: boolean,
    operation: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    await this.connect();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT pg_advisory_xact_lock${exclusive ? '' : '_shared'}(hashtextextended($1,0))`,
        [this.lockKey],
      );
      const value = await operation(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async fenced(client: PoolClient, instanceId: string): Promise<boolean> {
    return (
      (
        await client.query(
          'SELECT 1 FROM dsh_cluster_fenced WHERE namespace=$1 AND instance_id=$2',
          [this.namespace, instanceId],
        )
      ).rowCount !== 0
    );
  }

  async register(node: Omit<ClusterNode, 'expiresAt'>, ttlMs: number): Promise<ClusterNode> {
    return this.transaction(true, async (client) => {
      if (await this.fenced(client, node.instanceId))
        throw new ClusterError('node-fenced', 'cluster coordination: node-fenced');
      const existing = await client.query<{ instance_id: string; live: boolean }>(
        'SELECT instance_id,expires_at>clock_timestamp() AS live FROM dsh_cluster_nodes WHERE namespace=$1 AND node_id=$2',
        [this.namespace, node.id],
      );
      const old = existing.rows[0];
      if (
        old?.live &&
        old.instance_id !== node.instanceId &&
        !(await this.fenced(client, old.instance_id))
      )
        throw new ClusterError('node-id-in-use', 'cluster coordination: node-id-in-use');
      if (old && !old.live && old.instance_id === node.instanceId)
        throw new ClusterError(
          'node-incarnation-expired',
          'cluster coordination: node-incarnation-expired',
        );
      const result = await client.query<ClusterNode>(
        `INSERT INTO dsh_cluster_nodes AS n
        (namespace,node_id,instance_id,url,max_sessions,max_runs,active_runs,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+$8*interval '1 millisecond')
        ON CONFLICT(namespace,node_id) DO UPDATE SET instance_id=EXCLUDED.instance_id,url=EXCLUDED.url,
          max_sessions=EXCLUDED.max_sessions,max_runs=EXCLUDED.max_runs,active_runs=EXCLUDED.active_runs,expires_at=EXCLUDED.expires_at
        RETURNING ${nodeColumns('n')}`,
        [
          this.namespace,
          node.id,
          node.instanceId,
          node.url,
          node.maxSessions,
          node.maxRuns,
          node.activeRuns,
          ttlMs,
        ],
      );
      return result.rows[0]!;
    });
  }

  async heartbeat(
    node: Omit<ClusterNode, 'expiresAt'>,
    ttlMs: number,
  ): Promise<ClusterNode | undefined> {
    return this.transaction(false, async (client) => {
      await client.query(
        'SELECT 1 FROM dsh_cluster_nodes WHERE namespace=$1 AND node_id=$2 FOR UPDATE',
        [this.namespace, node.id],
      );
      const result = await client.query<ClusterNode>(
        `UPDATE dsh_cluster_nodes n SET url=$4,max_sessions=$5,max_runs=$6,active_runs=$7,
        expires_at=clock_timestamp()+$8*interval '1 millisecond'
        WHERE n.namespace=$1 AND n.node_id=$2 AND n.instance_id=$3 AND n.expires_at>clock_timestamp()
        AND NOT EXISTS(SELECT 1 FROM dsh_cluster_fenced f WHERE f.namespace=n.namespace AND f.instance_id=n.instance_id)
        RETURNING ${nodeColumns('n')}`,
        [
          this.namespace,
          node.id,
          node.instanceId,
          node.url,
          node.maxSessions,
          node.maxRuns,
          node.activeRuns,
          ttlMs,
        ],
      );
      return result.rows[0];
    });
  }

  async nodes(): Promise<ClusterNode[]> {
    await this.connect();
    return (
      await this.pool.query<ClusterNode>(
        `SELECT ${nodeColumns('n')} FROM dsh_cluster_nodes n
      WHERE n.namespace=$1 AND n.expires_at>clock_timestamp()
      AND NOT EXISTS(SELECT 1 FROM dsh_cluster_fenced f WHERE f.namespace=n.namespace AND f.instance_id=n.instance_id)
      ORDER BY n.node_id`,
        [this.namespace],
      )
    ).rows;
  }

  async get(sessionId: string): Promise<SessionOwnership | undefined> {
    await this.connect();
    return (
      await this.pool.query<SessionOwnership>(
        `SELECT ${ownerColumns('s')} FROM dsh_cluster_sessions s WHERE namespace=$1 AND session_id=$2`,
        [this.namespace, sessionId],
      )
    ).rows[0];
  }

  async getNode(nodeId: string): Promise<ClusterNode | undefined> {
    await this.connect();
    return (
      await this.pool.query<ClusterNode>(
        `SELECT ${nodeColumns('n')} FROM dsh_cluster_nodes n WHERE namespace=$1 AND node_id=$2`,
        [this.namespace, nodeId],
      )
    ).rows[0];
  }

  async retireExpired(owner: SessionOwnership): Promise<boolean> {
    return this.transaction(true, async (client) => {
      // The exclusive coordination lock excludes heartbeat/renew/register during this check.
      const result = await client.query(
        `INSERT INTO dsh_cluster_fenced(namespace,instance_id,node_id)
        SELECT s.namespace,s.instance_id,s.node_id FROM dsh_cluster_sessions s
        WHERE s.namespace=$1 AND s.session_id=$2 AND s.node_id=$3 AND s.instance_id=$4
        AND s.generation=$5 AND s.token=$6 AND s.phase<>'released'
        AND (EXISTS(SELECT 1 FROM dsh_cluster_fenced f WHERE f.namespace=s.namespace AND f.instance_id=s.instance_id)
          OR (s.lease_until<=clock_timestamp() AND NOT EXISTS(
            SELECT 1 FROM dsh_cluster_nodes n WHERE n.namespace=s.namespace AND n.node_id=s.node_id
            AND n.instance_id=s.instance_id AND n.expires_at>clock_timestamp())))
        ON CONFLICT(namespace,instance_id) DO UPDATE SET node_id=EXCLUDED.node_id
        RETURNING instance_id`,
        [
          this.namespace,
          owner.sessionId,
          owner.nodeId,
          owner.instanceId,
          owner.generation,
          owner.token,
        ],
      );
      return result.rows.length === 1;
    });
  }

  private async liveOwner(
    client: Pick<PoolClient, 'query'>,
    sessionId: string,
  ): Promise<SessionOwnership | undefined> {
    const result = await client.query<SessionOwnership>(
      `SELECT ${ownerColumns('s')} FROM dsh_cluster_sessions s
      JOIN dsh_cluster_nodes n ON n.namespace=s.namespace AND n.node_id=s.node_id AND n.instance_id=s.instance_id
      WHERE s.namespace=$1 AND s.session_id=$2 AND s.phase<>'released' AND s.lease_until>clock_timestamp() AND n.expires_at>clock_timestamp()
      AND NOT EXISTS(SELECT 1 FROM dsh_cluster_fenced f WHERE f.namespace=s.namespace AND f.instance_id=s.instance_id)`,
      [this.namespace, sessionId],
    );
    const current = result.rows[0];
    if (current?.phase === 'draining')
      throw new ClusterError('session-draining', 'cluster coordination: session-draining');
    return current;
  }

  async acquire(
    sessionId: string,
    candidates: readonly string[],
    leaseMs: number,
  ): Promise<SessionOwnership> {
    await this.connect();
    // Existing routes are reads; steady-state traffic does not take the placement lock.
    const existing = await this.liveOwner(this.pool, sessionId);
    if (existing) return existing;
    return this.transaction(true, async (client) => {
      const current = await this.liveOwner(client, sessionId);
      if (current) return current;
      const old = (
        await client.query<SessionOwnership>(
          `SELECT ${ownerColumns('s')} FROM dsh_cluster_sessions s WHERE namespace=$1 AND session_id=$2`,
          [this.namespace, sessionId],
        )
      ).rows[0];
      if (
        old &&
        old.phase !== 'released' &&
        old.phase !== 'reserved' &&
        !(await this.fenced(client, old.instanceId))
      )
        throw new ClusterError('fencing-required', 'cluster coordination: fencing-required');
      const generation = (old?.generation ?? 0) + 1;
      if (!Number.isSafeInteger(generation))
        throw new ClusterError(
          'generation-exhausted',
          'Session generation exceeds the supported range',
        );
      const selected = await client.query<ClusterNode>(
        `SELECT ${nodeColumns('n')} FROM dsh_cluster_nodes n
        CROSS JOIN LATERAL(SELECT count(*) AS count FROM dsh_cluster_sessions s WHERE s.namespace=n.namespace
          AND s.instance_id=n.instance_id AND s.phase<>'released' AND s.lease_until>clock_timestamp()) c
        WHERE n.namespace=$1 AND n.node_id=ANY($2::text[]) AND n.expires_at>clock_timestamp() AND c.count<n.max_sessions
        AND NOT EXISTS(SELECT 1 FROM dsh_cluster_fenced f WHERE f.namespace=n.namespace AND f.instance_id=n.instance_id)
        ORDER BY n.active_runs::numeric/n.max_runs,c.count::numeric/n.max_sessions,array_position($2::text[],n.node_id) LIMIT 1`,
        [this.namespace, [...candidates]],
      );
      const best = selected.rows[0];
      if (!best)
        throw new ClusterError('no-node-capacity', 'cluster coordination: no-node-capacity');
      const result = await client.query<SessionOwnership>(
        `INSERT INTO dsh_cluster_sessions AS s
        (namespace,session_id,node_id,instance_id,generation,token,phase,lease_until)
        VALUES($1,$2,$3,$4,$5,$6,'reserved',clock_timestamp()+$7*interval '1 millisecond')
        ON CONFLICT(namespace,session_id) DO UPDATE SET node_id=EXCLUDED.node_id,instance_id=EXCLUDED.instance_id,
          generation=EXCLUDED.generation,token=EXCLUDED.token,phase=EXCLUDED.phase,lease_until=EXCLUDED.lease_until
        RETURNING ${ownerColumns('s')}`,
        [this.namespace, sessionId, best.id, best.instanceId, generation, randomUUID(), leaseMs],
      );
      return result.rows[0]!;
    });
  }

  private async mutate(
    owner: SessionOwnership,
    action: 'renew' | 'drain' | 'release',
    leaseMs = 0,
  ): Promise<SessionOwnership | undefined> {
    return this.transaction(false, async (client) => {
      // Stable lock order: node, then Session. Heartbeats use the same node row.
      await client.query(
        'SELECT 1 FROM dsh_cluster_nodes WHERE namespace=$1 AND node_id=$2 FOR SHARE',
        [this.namespace, owner.nodeId],
      );
      await client.query(
        'SELECT 1 FROM dsh_cluster_sessions WHERE namespace=$1 AND session_id=$2 FOR UPDATE',
        [this.namespace, owner.sessionId],
      );
      const update =
        action === 'renew'
          ? "phase=CASE WHEN s.phase='reserved' THEN 'active' ELSE s.phase END,lease_until=clock_timestamp()+$7*interval '1 millisecond'"
          : action === 'drain'
            ? "phase='draining'"
            : "phase='released',lease_until=to_timestamp(0)";
      const phases =
        action === 'renew'
          ? ['reserved', 'active', 'draining']
          : action === 'drain'
            ? ['reserved', 'active']
            : ['draining'];
      const result = await client.query<SessionOwnership>(
        `UPDATE dsh_cluster_sessions s SET ${update}
        WHERE s.namespace=$1 AND s.session_id=$2 AND s.node_id=$3 AND s.instance_id=$4 AND s.generation=$5 AND s.token=$6
        AND s.phase=ANY($${action === 'renew' ? 8 : 7}::text[]) AND s.lease_until>clock_timestamp()
        AND EXISTS(SELECT 1 FROM dsh_cluster_nodes n WHERE n.namespace=s.namespace AND n.node_id=s.node_id
          AND n.instance_id=s.instance_id AND n.expires_at>clock_timestamp())
        AND NOT EXISTS(SELECT 1 FROM dsh_cluster_fenced f WHERE f.namespace=s.namespace AND f.instance_id=s.instance_id)
        RETURNING ${ownerColumns('s')}`,
        [
          this.namespace,
          owner.sessionId,
          owner.nodeId,
          owner.instanceId,
          owner.generation,
          owner.token,
          ...(action === 'renew' ? [leaseMs, phases] : [phases]),
        ],
      );
      return result.rows[0];
    });
  }

  renew(owner: SessionOwnership, leaseMs: number): Promise<SessionOwnership | undefined> {
    return this.mutate(owner, 'renew', leaseMs);
  }
  drain(owner: SessionOwnership): Promise<SessionOwnership | undefined> {
    return this.mutate(owner, 'drain');
  }
  async release(owner: SessionOwnership): Promise<boolean> {
    return !!(await this.mutate(owner, 'release'));
  }

  async fenceNode(nodeId: string, instanceId: string): Promise<void> {
    await this.transaction(true, async (client) => {
      await client.query(
        'INSERT INTO dsh_cluster_fenced(namespace,instance_id,node_id) VALUES($1,$2,$3) ON CONFLICT(namespace,instance_id) DO NOTHING',
        [this.namespace, instanceId, nodeId],
      );
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.pool.end();
  }
}
