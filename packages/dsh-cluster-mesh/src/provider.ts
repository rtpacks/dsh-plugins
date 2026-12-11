import { Context, Service } from '@deepseek-ai/cordis';

/** A process incarnation; restarting the same node must use a new instanceId. */
export interface ClusterNode {
  id: string;
  instanceId: string;
  url: string;
  maxSessions: number;
  maxRuns: number;
  activeRuns: number;
  expiresAt: number;
}

/** A fenced, versioned Session assignment. Released records preserve the generation. */
export interface SessionOwnership {
  sessionId: string;
  nodeId: string;
  instanceId: string;
  generation: number;
  token: string;
  phase: 'reserved' | 'active' | 'draining' | 'released';
  leaseUntil: number;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    clusterProvider: ClusterProvider;
  }
}

/** Distributed coordination only. Providers must compare complete ownership tokens atomically. */
export abstract class ClusterProvider extends Service {
  constructor(ctx: Context) {
    super(ctx, 'clusterProvider');
  }

  abstract register(node: Omit<ClusterNode, 'expiresAt'>, ttlMs: number): Promise<ClusterNode>;
  /** An expired process must register with a new incarnation, never resurrect its lease. */
  abstract heartbeat(
    node: Omit<ClusterNode, 'expiresAt'>,
    ttlMs: number,
  ): Promise<ClusterNode | undefined>;
  abstract nodes(): Promise<ClusterNode[]>;
  /** Return the registered instance and heartbeat deadline, including expired records. */
  abstract getNode(nodeId: string): Promise<ClusterNode | undefined>;
  abstract get(sessionId: string): Promise<SessionOwnership | undefined>;
  /** Atomically return the existing assignment or choose among healthy candidates by load. */
  abstract acquire(
    sessionId: string,
    candidates: readonly string[],
    ttlMs: number,
  ): Promise<SessionOwnership>;
  /** First renewal activates a reservation before the runtime may open any writer. */
  abstract renew(owner: SessionOwnership, ttlMs: number): Promise<SessionOwnership | undefined>;
  abstract drain(owner: SessionOwnership): Promise<SessionOwnership | undefined>;
  /** Release only after the runtime has flushed and closed its owned handles. */
  abstract release(owner: SessionOwnership): Promise<boolean>;
  /** Retire an instance only if this exact assignment still matches and its heartbeat is expired. */
  abstract retireExpired(owner: SessionOwnership): Promise<boolean>;
  /** Explicitly retire a stopped instance; automatic retirement uses retireExpired. */
  abstract fenceNode(nodeId: string, instanceId: string): Promise<void>;
  abstract close(): Promise<void>;
}

export class ClusterError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 503,
  ) {
    super(message);
    this.name = 'ClusterError';
  }
}

export function sameOwner(a: SessionOwnership, b: SessionOwnership): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.nodeId === b.nodeId &&
    a.instanceId === b.instanceId &&
    a.generation === b.generation &&
    a.token === b.token
  );
}
