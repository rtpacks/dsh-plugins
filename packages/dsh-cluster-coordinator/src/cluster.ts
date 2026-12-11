import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Context, Service } from '@deepseek-ai/cordis';
import type { ResolvedConfig } from './config.ts';
import { ClusterError, sameOwner, type ClusterNode, type SessionOwnership } from './provider.ts';

export interface SessionOpenOptions {
  create?: { cwd: string; agentPreset?: string };
}

/** Adapter owns official DSH handles; coordination never reaches into DSH internals. */
export interface ClusterRuntime {
  open(owner: SessionOwnership, options: SessionOpenOptions): Promise<void>;
  busy(sessionId: string): boolean;
  activeRuns(): number;
  close(sessionId: string): Promise<void>;
  fence(): Promise<void>;
}

interface LocalSession {
  owner: SessionOwnership;
  lastFinished: number;
  wasBusy: boolean;
  requests: number;
  ready: boolean;
  opening: Promise<void> | undefined;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    cluster: Cluster;
  }
}

/** Session placement, lifecycle and routing policy over an injected coordination provider. */
export class Cluster extends Service {
  readonly instanceId = randomUUID();
  private readonly local = new Map<string, LocalSession>();
  private timer: NodeJS.Timeout | undefined;
  private watchdog: NodeJS.Timeout | undefined;
  private healthyUntil = 0;
  private ticking: Promise<void> | undefined;
  private closing = false;
  private fenced = false;
  private fencing: Promise<void> | undefined;
  private readonly releases = new Map<string, Promise<boolean>>();
  private readonly listeners = new Set<(sessionId?: string) => void>();

  constructor(
    ctx: Context,
    readonly config: ResolvedConfig,
    private readonly runtime: ClusterRuntime,
  ) {
    super(ctx, 'cluster');
  }

  private node(): Omit<ClusterNode, 'expiresAt'> {
    return {
      id: this.config.nodeId,
      instanceId: this.instanceId,
      url: this.config.nodeUrl,
      maxSessions: this.config.maxSessions,
      maxRuns: this.config.maxRuns,
      activeRuns: this.runtime.activeRuns(),
    };
  }

  async start(): Promise<void> {
    const started = performance.now();
    await this.ctx.clusterProvider.register(this.node(), this.config.leaseMs);
    this.healthyUntil = started + this.config.leaseMs;
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => this.ctx.logger.warn(error));
    }, this.config.heartbeatMs);
    this.timer.unref();
    this.watchdog = setInterval(
      () => {
        if (!this.fenced && performance.now() >= this.healthyUntil)
          void this.fence().catch((error: unknown) => this.ctx.logger.error(error));
      },
      Math.min(this.config.heartbeatMs, 250),
    );
    this.watchdog.unref();
  }

  assertHealthy(): void {
    if (!this.fenced && !this.closing && performance.now() >= this.healthyUntil)
      void this.fence().catch((error: unknown) => this.ctx.logger.error(error));
    if (this.fenced || this.closing || performance.now() >= this.healthyUntil)
      throw new ClusterError('node-fenced', 'this cluster process has lost its lease');
  }

  nodes(): Promise<ClusterNode[]> {
    this.assertHealthy();
    return this.ctx.clusterProvider.nodes();
  }

  getOwnership(sessionId: string): Promise<SessionOwnership | undefined> {
    return this.ctx.clusterProvider.get(sessionId);
  }

  async route(sessionId: string): Promise<{ owner: SessionOwnership; node: ClusterNode }> {
    this.assertHealthy();
    let nodes = await this.ctx.clusterProvider.nodes();
    const previous = await this.ctx.clusterProvider.get(sessionId);
    if (
      this.config.sessionAffinity !== 'migratable' &&
      previous &&
      previous.phase !== 'reserved' &&
      !nodes.some((node) => node.id === previous.nodeId && node.instanceId === previous.instanceId)
    )
      throw new ClusterError(
        'session-pinned',
        "Session owner is unavailable; set sessionAffinity: 'migratable' to allow cross-node takeover",
        409,
      );
    // Provider makes final selection atomically; sorting supplies stable tie-breaking only.
    const acquire = () =>
      this.ctx.clusterProvider.acquire(
        sessionId,
        nodes.map((node) => node.id).sort(),
        this.config.leaseMs,
      );
    let owner: SessionOwnership;
    try {
      owner = await acquire();
    } catch (error) {
      if (!(error instanceof ClusterError) || error.code !== 'fencing-required' || !previous)
        throw error;
      if (this.config.sessionAffinity !== 'migratable')
        throw new ClusterError(
          'session-pinned',
          "Cross-node takeover requires sessionAffinity: 'migratable'",
          409,
        );
      await this.recoverOwner(previous);
      this.assertHealthy();
      nodes = await this.ctx.clusterProvider.nodes();
      owner = await acquire();
    }
    const node = nodes.find(
      (node) => node.id === owner.nodeId && node.instanceId === owner.instanceId,
    );
    if (!node) throw new ClusterError('owner-unavailable', 'Session owner is unavailable');
    return { owner, node };
  }

  private async recoverOwner(owner: SessionOwnership): Promise<void> {
    const previousNode = await this.ctx.clusterProvider.getNode(owner.nodeId);
    if (previousNode?.instanceId === owner.instanceId) {
      let response: Response | undefined;
      try {
        response = await fetch(new URL('/cluster/health', previousNode.url), {
          redirect: 'manual',
          signal: AbortSignal.timeout(this.config.probeTimeoutMs),
        });
        const health = (await response.json()) as {
          nodeId?: string;
          instanceId?: string;
          error?: { code?: string };
        };
        if (response.ok && health.nodeId === owner.nodeId && health.instanceId === owner.instanceId)
          throw new ClusterError(
            'owner-still-reachable',
            'Expired owner still reports healthy; retry after it loses its lease',
          );
        if (!response.ok && !(response.status === 503 && health.error?.code === 'node-fenced'))
          throw new ClusterError(
            'owner-probe-failed',
            'Owner probe returned an unexpected response',
          );
        if (
          response.ok &&
          (typeof health.nodeId !== 'string' || typeof health.instanceId !== 'string')
        )
          throw new ClusterError('owner-probe-failed', 'Owner probe returned an invalid identity');
      } catch (error) {
        if (error instanceof ClusterError) throw error;
        if (response)
          throw new ClusterError(
            'owner-probe-failed',
            'Owner probe returned an unreadable response',
          );
        // A transport failure alone grants no ownership: the Provider rechecks both
        // lease deadlines and the complete previous token atomically below.
      }
    }
    this.assertHealthy();
    // A concurrent ingress may already have replaced this assignment. In either
    // case route() reacquires through the Provider's atomic checks, never this snapshot.
    await this.ctx.clusterProvider.retireExpired(owner);
  }

  /** Hold request admission through a unary operation, never for a passive stream lifetime. */
  async admit(owner: SessionOwnership, options: SessionOpenOptions = {}): Promise<() => void> {
    this.assertHealthy();
    if (owner.nodeId !== this.config.nodeId || owner.instanceId !== this.instanceId)
      throw new ClusterError('stale-owner', 'request targets another process', 409);
    const current = await this.ctx.clusterProvider.renew(owner, this.config.leaseMs);
    this.assertHealthy();
    if (!current || current.phase !== 'active')
      throw new ClusterError('stale-owner', 'Session ownership changed', 409);
    let state = this.local.get(owner.sessionId);
    if (state && (!sameOwner(state.owner, owner) || state.owner.phase !== 'active'))
      throw new ClusterError('session-draining', 'Session is being released', 409);
    if (!state) {
      // Publish before awaiting open so concurrent requests share one owned handle.
      state = {
        owner: current,
        lastFinished: performance.now(),
        wasBusy: false,
        requests: 0,
        ready: false,
        opening: undefined,
      };
      this.local.set(owner.sessionId, state);
    }
    if (!state.ready && !state.opening) {
      const captured = state;
      state.opening = this.runtime
        .open(current, options)
        .then(() => {
          captured.ready = true;
        })
        .finally(() => {
          captured.opening = undefined;
        });
    }
    state.requests++;
    let released = false;
    const release = (): void => {
      if (!released) {
        released = true;
        state.requests--;
      }
    };
    try {
      await state.opening;
      this.assertHealthy();
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Run-end events start the sticky interval; reads, subscriptions and heartbeats do not. */
  finished(sessionId: string): void {
    const state = this.local.get(sessionId);
    if (state) {
      state.lastFinished = performance.now();
      state.wasBusy = false;
    }
  }

  async assertSession(sessionId: string): Promise<void> {
    this.assertHealthy();
    const state = this.local.get(sessionId);
    if (
      !state ||
      state.owner.phase !== 'active' ||
      !(await this.ctx.clusterProvider.renew(state.owner, this.config.leaseMs))
    )
      throw new ClusterError('stale-owner', 'Session has no valid local execution owner', 409);
    this.assertHealthy();
  }

  onInvalidate(listener: (sessionId?: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private invalidate(sessionId?: string): void {
    for (const listener of this.listeners) listener(sessionId);
  }

  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = this.maintain().finally(() => {
      this.ticking = undefined;
    });
    return this.ticking;
  }

  private async maintain(): Promise<void> {
    this.assertHealthy();
    const started = performance.now();
    const node = await this.ctx.clusterProvider.heartbeat(this.node(), this.config.leaseMs);
    if (!node) {
      await this.fence();
      return;
    }
    // Use request-start monotonic time; a delayed response never extends local safety.
    if (started + this.config.leaseMs <= performance.now()) {
      await this.fence();
      return;
    }
    this.healthyUntil = started + this.config.leaseMs;
    const states = [...this.local];
    const renewed = await Promise.all(
      states.map(([, state]) => this.ctx.clusterProvider.renew(state.owner, this.config.leaseMs)),
    );
    for (const [index, [id, state]] of states.entries()) {
      const owner = renewed[index];
      if (!owner) {
        // A concurrent normal release can retire this exact entry during renewal.
        if (this.local.get(id) !== state || this.releases.has(id)) continue;
        await this.fence();
        return;
      }
      if (state.owner.phase !== 'draining' || owner.phase === 'draining') state.owner = owner;
      const busy = this.runtime.busy(id);
      if (busy) state.wasBusy = true;
      else if (state.wasBusy) this.finished(id);
      if (
        this.config.sessionAffinity === 'migratable' &&
        !busy &&
        !state.requests &&
        (state.owner.phase === 'draining' ||
          performance.now() - state.lastFinished >= this.config.idleMs)
      ) {
        // Persistence/handle teardown can take longer than a heartbeat. Renew independently.
        void this.release(id).catch((error: unknown) => this.ctx.logger.warn(error));
      }
    }
  }

  release(sessionId: string): Promise<boolean> {
    const pending = this.releases.get(sessionId);
    if (pending) return pending;
    const task = this.releaseSession(sessionId);
    this.releases.set(sessionId, task);
    const settled = (): void => {
      this.releases.delete(sessionId);
    };
    void task.then(settled, settled);
    return task;
  }

  private async releaseSession(sessionId: string): Promise<boolean> {
    this.assertHealthy();
    if (this.config.sessionAffinity !== 'migratable')
      throw new ClusterError(
        'session-pinned',
        "Cross-node release requires sessionAffinity: 'migratable'",
        409,
      );
    const state = this.local.get(sessionId);
    if (
      !state ||
      state.requests ||
      this.runtime.busy(sessionId) ||
      state.owner.phase === 'released'
    )
      return false;
    // Close local admission synchronously before the distributed transition yields.
    if (state.owner.phase !== 'draining') {
      state.owner = { ...state.owner, phase: 'draining' };
      const draining = await this.ctx.clusterProvider.drain(state.owner);
      if (!draining) {
        await this.fence();
        return false;
      }
      state.owner = draining;
    }
    this.invalidate(sessionId);
    await state.opening;
    await this.runtime.close(sessionId);
    if (!(await this.ctx.clusterProvider.release(state.owner)))
      throw new ClusterError('release-lost', 'runtime closed but ownership release failed');
    this.local.delete(sessionId);
    return true;
  }

  /** Call only after an operator/supervisor confirms the former process was terminated or isolated. */
  async confirmFenced(nodeId: string, instanceId: string): Promise<void> {
    this.assertHealthy();
    if (this.config.sessionAffinity !== 'migratable')
      throw new ClusterError(
        'session-pinned',
        "Takeover requires sessionAffinity: 'migratable'",
        409,
      );
    await this.ctx.clusterProvider.fenceNode(nodeId, instanceId);
  }

  private async fence(): Promise<void> {
    if (this.fencing) return this.fencing;
    this.fenced = true;
    clearInterval(this.timer);
    clearInterval(this.watchdog);
    this.invalidate();
    // Publish confirmed retirement only after all owned runtime resources have stopped.
    this.fencing = (async () => {
      await this.runtime.fence();
      await this.ctx.clusterProvider.fenceNode(this.config.nodeId, this.instanceId);
    })();
    return this.fencing;
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    clearInterval(this.timer);
    clearInterval(this.watchdog);
    await this.ticking?.catch((error: unknown) => this.ctx.logger.warn(error));
    await this.fence();
  }
}
