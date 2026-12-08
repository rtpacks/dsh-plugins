import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { Context } from '@deepseek-ai/cordis';
import { installModelSelection, type AgentHandle, type AgentSetup } from '@deepseek-ai/dsh-agent';
import { brandString } from '@deepseek-ai/dsh-brand';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-agent-default-model';
import type {} from '@deepseek-ai/dsh-agent-preset-registry';
import type {} from '@deepseek-ai/dsh-api-gateway';
import type {} from '@deepseek-ai/dsh-session-persistence';
import type {} from '@deepseek-ai/dsh-jobs';
import type { Cluster, ClusterRuntime, SessionOpenOptions } from './cluster.ts';
import type { ResolvedConfig } from './config.ts';
import { ClusterError, type SessionOwnership } from './provider.ts';

/** DSH 0.2.2-rc.5 adapter; uses owned handles and public services, never patches DSH methods. */
export class DshRuntime implements ClusterRuntime {
  private readonly handles = new Map<string, AgentHandle>();
  private readonly managed = new Set<string>();
  private readonly closingHandles = new Map<string, Promise<void>>();
  private readonly slots = new Set<string>();
  private readonly opening = new Set<Promise<void>>();
  private closing = false;

  constructor(
    private readonly ctx: Context,
    private readonly config: ResolvedConfig,
  ) {}

  bind(cluster: Cluster): void {
    this.ctx.on(
      'agent/pre-step',
      async ({ agent, signal }, next) => {
        const root = this.root(agent.id);
        if (!this.managed.has(root)) return next();
        await cluster.assertSession(root);
        while (!this.slots.has(root) && this.slots.size >= this.config.maxRuns) {
          await delay(25, undefined, { signal });
          await cluster.assertSession(root);
        }
        signal.throwIfAborted();
        this.slots.add(root);
        return next();
      },
      { global: true, prepend: true },
    );
    this.ctx.on(
      'agent/status',
      ({ agent, status }) => {
        if (status === 'idle' && this.managed.has(agent.id)) {
          this.slots.delete(agent.id);
          cluster.finished(agent.id);
        }
      },
      { global: true },
    );
  }

  private root(sessionId: string): string {
    const seen = new Set<string>();
    let id = sessionId;
    while (!seen.has(id)) {
      seen.add(id);
      const parent = this.ctx.sessions.get(brandString<SessionId>(id))?.header.parentSession;
      if (!parent) break;
      id = parent;
    }
    return id;
  }

  activeRuns(): number {
    return this.slots.size;
  }

  busy(sessionId: string): boolean {
    for (const agent of this.ctx.agents.list()) {
      if (this.root(agent.id) !== sessionId) continue;
      if (agent.status === 'running' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length)
        return true;
      const jobs = this.ctx.get('jobs')?.list(agent.id) ?? [];
      if (jobs.some((job) => job.status === 'running' || job.status === 'stopping')) return true;
    }
    return this.ctx.typertGateway
      .getPendingRemoteEvents()
      .some((event) => this.root(event.agentId) === sessionId);
  }

  open(owner: SessionOwnership, options: SessionOpenOptions): Promise<void> {
    if (this.closing)
      return Promise.reject(new ClusterError('node-fenced', 'DSH runtime is closing'));
    this.managed.add(owner.sessionId);
    const task = this.openHandle(owner.sessionId, options).catch(async (error: unknown) => {
      await this.close(owner.sessionId);
      this.managed.delete(owner.sessionId);
      throw error;
    });
    this.opening.add(task);
    void task.then(
      () => this.opening.delete(task),
      () => this.opening.delete(task),
    );
    return task;
  }

  private async openHandle(sessionId: string, options: SessionOpenOptions): Promise<void> {
    if (this.handles.has(sessionId)) return;
    const id = brandString<SessionId>(sessionId);
    if (this.ctx.agents.get(id))
      throw new ClusterError(
        'unmanaged-session',
        'Session was opened outside the cluster-owned lifecycle',
        409,
      );
    const snapshot = await this.ctx.sessionPersistence.stat(id);
    if (!snapshot && !options.create)
      throw new ClusterError(
        'session-not-found',
        `Session ${sessionId} is absent from this persistence provider`,
        404,
      );
    if (snapshot?.header.origin === 'subagent')
      throw new ClusterError(
        'subagent-owner',
        'subagent sessions follow their parent execution node',
        409,
      );
    const cwd = snapshot?.header.cwd ?? options.create?.cwd;
    if (!cwd) throw new ClusterError('workspace-required', 'Session has no working directory', 409);
    await mkdir(cwd, { recursive: true });
    let presetId = options.create?.agentPreset ?? snapshot?.header.agentPreset;
    if (snapshot) {
      await using stored = await this.ctx.sessionPersistence.open(id, 'read');
      const { events } = await stored.read();
      if (options.create && events.some((event) => event.type === 'turn/start'))
        throw new ClusterError(
          'session-already-started',
          'create requires a blank Session ID; omit sessionId to create a new conversation',
          409,
        );
      for (const event of events) {
        if (event.type === 'agent-preset/selected') presetId = event.data.agentPreset;
      }
    }
    const presets = this.ctx.get('agentPresets');
    const resolvedId = presets ? (await presets.resolve(presetId)).id : undefined;
    const setup: AgentSetup = async (agentCtx) => {
      installModelSelection(agentCtx);
      if (resolvedId !== undefined && presets) await presets.mount(agentCtx, resolvedId);
    };
    const defaults = this.ctx.agentDefaultModel;
    const agentOptions = {
      get provider() {
        return defaults.currentSelection().provider;
      },
      get model() {
        return defaults.currentSelection().model;
      },
      get reasoningEffort() {
        return defaults.currentSelection().reasoningEffort;
      },
    };
    const handle = snapshot
      ? await this.ctx.agents.resume({ resumeSessionId: id, agentOptions, setup })
      : await this.ctx.agents.create({
          sessionId: id,
          agentOptions,
          meta: { cwd, ...(resolvedId === undefined ? {} : { agentPreset: resolvedId }) },
          setup,
        });
    this.handles.set(sessionId, handle);
    if (this.closing) {
      await this.close(sessionId);
      throw new ClusterError('node-fenced', 'runtime closed during Session activation');
    }
    // Materialize even a blank Session before returning its identity to another node.
    await this.ctx.sessions.flush(handle.agent.session);
  }

  close(sessionId: string): Promise<void> {
    const pending = this.closingHandles.get(sessionId);
    if (pending) return pending;
    const task = this.closeHandle(sessionId);
    this.closingHandles.set(sessionId, task);
    const settled = (): void => {
      this.closingHandles.delete(sessionId);
    };
    void task.then(settled, settled);
    return task;
  }

  private async closeHandle(sessionId: string): Promise<void> {
    const handle = this.handles.get(sessionId);
    if (!handle) return;
    await this.ctx.sessions.flush(handle.agent.session);
    await handle.dispose();
    this.handles.delete(sessionId);
    this.managed.delete(sessionId);
    this.slots.delete(sessionId);
  }

  async fence(): Promise<void> {
    this.closing = true;
    for (const handle of this.handles.values())
      handle.agent.cancel({ kind: 'disposed' }, { keepInbox: true });
    await Promise.allSettled([...this.opening]);
    const results = await Promise.allSettled([...this.handles.keys()].map((id) => this.close(id)));
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason as Error] : [],
    );
    if (errors.length)
      throw new AggregateError(
        errors,
        'DSH handle shutdown failed; ownership remains fenced from takeover',
      );
  }
}
