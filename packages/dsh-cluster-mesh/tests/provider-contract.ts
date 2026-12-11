import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Context } from '@deepseek-ai/cordis';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Cluster, type ClusterRuntime } from '../src/cluster.ts';
import { resolveConfig } from '../src/config.ts';
import type { ClusterProvider } from '../src/provider.ts';
import { until } from './helpers.ts';

export interface ProviderTestBackend {
  create(ctx: Context, namespace: string): Promise<ClusterProvider>;
  install(ctx: Context, namespace: string): void;
  stop(): Promise<void>;
}

export function providerContract(
  label: string,
  available: boolean,
  start: () => Promise<ProviderTestBackend>,
): void {
  describe.skipIf(!available)(label, () => {
    let backend: ProviderTestBackend;
    const providers: ClusterProvider[] = [];
    const clusters: Cluster[] = [];
    beforeAll(async () => {
      backend = await start();
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      await Promise.all(clusters.splice(0).map((cluster) => cluster.close()));
      await Promise.all(providers.splice(0).map((provider) => provider.close()));
    });
    afterAll(async () => {
      await backend.stop();
    });

    async function provider(namespace = randomUUID(), ctx = new Context()) {
      const value = await backend.create(ctx, namespace);
      providers.push(value);
      return value;
    }
    const node = (id: string, instanceId = `${id}-process`) => ({
      id,
      instanceId,
      url: `http://node-${id}:9100`,
      activeRuns: 0,
      maxSessions: 100,
      maxRuns: 4,
    });

    it('atomically assigns one Session across independent ingress clients and balances separate Sessions', async () => {
      const namespace = randomUUID();
      const a = await provider(namespace);
      const b = await provider(namespace);
      await a.register(node('A'), 30_000);
      await b.register(node('B'), 30_000);
      const owners = await Promise.all(
        Array.from({ length: 60 }, (_, i) =>
          (i % 2 ? a : b).acquire('same-session', ['A', 'B'], 30_000),
        ),
      );
      expect(new Set(owners.map((owner) => owner.token)).size).toBe(1);
      const separate = await Promise.all(
        Array.from({ length: 20 }, (_, i) => a.acquire(`s-${i}`, ['A', 'B'], 30_000)),
      );
      expect(new Set(separate.map((owner) => owner.nodeId)).size).toBe(2);
      const countA = separate.filter((owner) => owner.nodeId === 'A').length;
      expect(Math.abs(countA - (20 - countA))).toBeLessThanOrEqual(2);
    });

    it('uses executing load and capacity in placement', async () => {
      const value = await provider();
      await value.register({ ...node('A'), activeRuns: 3 }, 30_000);
      await value.register({ ...node('B'), maxSessions: 1 }, 30_000);
      expect((await value.acquire('one', ['A', 'B'], 30_000)).nodeId).toBe('B');
      expect((await value.acquire('two', ['A', 'B'], 30_000)).nodeId).toBe('A');
    });

    it('rejects a duplicate live node ID and prevents expired process resurrection', async () => {
      const value = await provider();
      await value.register(node('A'), 70);
      await expect(value.register(node('A', 'replacement'), 30_000)).rejects.toMatchObject({
        code: 'node-id-in-use',
      });
      await delay(90);
      expect(await value.heartbeat(node('A'), 30_000)).toBeUndefined();
      await value.register(node('A', 'replacement'), 30_000);
      expect(await value.heartbeat(node('A'), 30_000)).toBeUndefined();
      expect((await value.nodes()).map((entry) => entry.instanceId)).toEqual(['replacement']);
    });

    it('requires retirement before directly assigning an expired active owner', async () => {
      const value = await provider();
      await value.register(node('A'), 70);
      await value.register(node('B'), 30_000);
      const old = await value.acquire('session', ['A'], 70);
      await value.renew(old, 70);
      await delay(90);
      await expect(value.acquire('session', ['B'], 30_000)).rejects.toMatchObject({
        code: 'fencing-required',
      });
      await value.fenceNode('A', 'A-process');
      const fresh = await value.acquire('session', ['B'], 30_000);
      expect(fresh.nodeId).toBe('B');
      expect(fresh.generation).toBe(old.generation + 1);
      expect(await value.renew(old, 30_000)).toBeUndefined();
      expect(await value.release(old)).toBe(false);
    });

    it('drains before release, preserves generations and rejects stale tokens', async () => {
      const value = await provider();
      await value.register(node('A'), 30_000);
      await value.register(node('B'), 30_000);
      const old = await value.acquire('session', ['A'], 30_000);
      expect(await value.release(old)).toBe(false);
      const draining = await value.drain(old);
      expect(draining?.phase).toBe('draining');
      await expect(value.acquire('session', ['B'], 30_000)).rejects.toMatchObject({
        code: 'session-draining',
      });
      expect(await value.release(draining!)).toBe(true);
      const fresh = await value.acquire('session', ['B'], 30_000);
      expect(fresh.generation).toBe(2);
      expect(await value.drain(old)).toBeUndefined();
      expect(await value.renew(old, 30_000)).toBeUndefined();
    });

    it('atomically retires an expired instance and rejects every old token afterwards', async () => {
      const value = await provider();
      await value.register(node('A'), 70);
      await value.register(node('B'), 30_000);
      const old = (await value.renew(await value.acquire('expired', ['A'], 70), 70))!;
      expect(await value.retireExpired(old)).toBe(false);
      await delay(90);
      expect((await value.getNode('A'))?.url).toBe(node('A').url);
      expect(await value.retireExpired({ ...old, token: 'stale' })).toBe(false);
      expect(await value.retireExpired(old)).toBe(true);
      const owners = await Promise.all(
        Array.from({ length: 20 }, () => value.acquire('expired', ['B'], 30_000)),
      );
      expect(new Set(owners.map((owner) => owner.token)).size).toBe(1);
      expect(owners[0]?.generation).toBe(old.generation + 1);
      expect(await value.heartbeat(node('A'), 30_000)).toBeUndefined();
      expect(await value.renew(old, 30_000)).toBeUndefined();
      expect(await value.retireExpired(old)).toBe(false);
    });

    it('refuses automatic retirement when only the session lease expired but its node is live', async () => {
      const value = await provider();
      await value.register(node('A'), 30_000);
      const old = (await value.renew(await value.acquire('session-only', ['A'], 50), 50))!;
      await delay(70);
      expect(await value.retireExpired(old)).toBe(false);
      expect(await value.heartbeat(node('A'), 30_000)).toBeDefined();
    });

    async function failedPeer() {
      const ctx = new Context();
      const value = await provider(randomUUID(), ctx);
      const cluster = new Cluster(
        ctx,
        resolveConfig({
          provider: 'external',
          nodeId: 'B',
          nodeUrl: 'http://node-b:9100',
          secret: 'a'.repeat(32),
          sessionAffinity: 'migratable',
        }),
        {
          open: async () => {},
          busy: () => false,
          activeRuns: () => 0,
          close: async () => {},
          fence: async () => {},
        },
      );
      clusters.push(cluster);
      await cluster.start();
      await value.register(node('A'), 70);
      const old = (await value.renew(await value.acquire('peer', ['A'], 70), 70))!;
      await delay(90);
      return { cluster, value, old };
    }

    it('uses expired heartbeat records without HTTP probes and acquires one owner across ingresses', async () => {
      const { cluster, value, old } = await failedPeer();
      const probe = vi.spyOn(globalThis, 'fetch');
      const routes = await Promise.all(Array.from({ length: 10 }, () => cluster.route('peer')));
      expect(probe).not.toHaveBeenCalled();
      expect(new Set(routes.map(({ owner }) => owner.token)).size).toBe(1);
      expect(routes[0]?.owner.nodeId).toBe('B');
      expect(routes[0]?.owner.generation).toBe(old.generation + 1);
      expect(await value.renew(old, 30_000)).toBeUndefined();
    });

    it('takes over after heartbeat expiry even if the old session deadline has not elapsed', async () => {
      const ctx = new Context();
      const value = await provider(randomUUID(), ctx);
      const cluster = new Cluster(
        ctx,
        resolveConfig({
          provider: 'external',
          nodeId: 'B',
          nodeUrl: 'http://node-b:9100',
          secret: 'a'.repeat(32),
          heartbeatMs: 1000,
          heartbeatTtlMs: 10000,
          sessionAffinityMs: 180000,
        }),
        {
          open: async () => {},
          busy: () => false,
          activeRuns: () => 0,
          close: async () => {},
          fence: async () => {},
        },
      );
      clusters.push(cluster);
      await cluster.start();
      await value.register(node('A'), 70);
      const old = (await value.renew(await value.acquire('long-session', ['A'], 180000), 180000))!;
      await delay(90);
      const restored = await cluster.route('long-session');
      expect(restored.node.id).toBe('B');
      expect(restored.owner.generation).toBe(old.generation + 1);
      expect(await value.renew(old, 180000)).toBeUndefined();
      expect(await value.drain(old)).toBeUndefined();
      expect(await value.release(old)).toBe(false);
    });

    it('rechecks a refreshed heartbeat rather than using its former expiry', async () => {
      const value = await provider();
      await value.register(node('A'), 200);
      const owner = (await value.renew(await value.acquire('refreshed', ['A'], 30000), 30000))!;
      await value.heartbeat(node('A'), 30000);
      await delay(220);
      expect(await value.retireExpired(owner)).toBe(false);
      expect((await value.acquire('refreshed', ['A'], 30000)).token).toBe(owner.token);
    });

    it('has no lingering execution slots after a process incarnation changes', async () => {
      const value = await provider();
      await value.register({ ...node('A'), maxSessions: 1, activeRuns: 1 }, 30_000);
      await value.acquire('old', ['A'], 30_000);
      await value.fenceNode('A', 'A-process');
      await value.register({ ...node('A', 'new-process'), maxSessions: 1 }, 30_000);
      const fresh = await value.acquire('new', ['A'], 30_000);
      expect(fresh.instanceId).toBe('new-process');
    });

    it('never lets reads or open pages extend the post-execution sticky period', async () => {
      const ctx = new Context();
      await provider(randomUUID(), ctx);
      const opened = new Set<string>();
      let busy = true;
      const runtime: ClusterRuntime = {
        open: vi.fn(async (owner) => {
          opened.add(owner.sessionId);
        }),
        busy: () => busy,
        activeRuns: () => (busy ? 1 : 0),
        close: vi.fn(async (id) => {
          opened.delete(id);
        }),
        fence: async () => {
          opened.clear();
        },
      };
      const config = resolveConfig({
        provider: 'external',
        nodeId: 'A',
        nodeUrl: 'http://node-a:9100',
        secret: 'a'.repeat(32),
        sessionAffinity: 'migratable',
        sessionAffinityMs: 60,
        heartbeatMs: 1000,
        heartbeatTtlMs: 3000,
      });
      const cluster = new Cluster(ctx, config, runtime);
      clusters.push(cluster);
      await cluster.start();
      const { owner } = await cluster.route('session');
      (await cluster.admit(owner))();
      await delay(80);
      await cluster.tick();
      expect(opened.has('session')).toBe(true);
      busy = false;
      cluster.finished('session');
      await delay(40);
      (await cluster.admit(owner))();
      await delay(40);
      await cluster.tick();
      await until(async () => (await ctx.clusterProvider.get('session'))?.phase === 'released');
      expect(opened.size).toBe(0);
      expect(runtime.close).toHaveBeenCalledOnce();
      expect((await ctx.clusterProvider.get('session'))?.phase).toBe('released');
    });

    it('blocks new admission while draining and keeps ownership until handle disposal finishes', async () => {
      const ctx = new Context();
      await provider(randomUUID(), ctx);
      let finish!: () => void;
      const closed = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const runtime: ClusterRuntime = {
        open: async () => {},
        busy: () => false,
        activeRuns: () => 0,
        close: () => closed,
        fence: async () => {},
      };
      const cluster = new Cluster(
        ctx,
        resolveConfig({
          provider: 'external',
          nodeId: 'A',
          nodeUrl: 'http://node-a:9100',
          secret: 'a'.repeat(32),
          sessionAffinity: 'migratable',
        }),
        runtime,
      );
      clusters.push(cluster);
      await cluster.start();
      const { owner } = await cluster.route('session');
      (await cluster.admit(owner))();
      const release = cluster.release('session');
      await delay(20);
      expect((await ctx.clusterProvider.get('session'))?.phase).toBe('draining');
      await expect(cluster.admit(owner)).rejects.toMatchObject({ code: 'stale-owner' });
      finish();
      expect(await release).toBe(true);
    });

    it('blocks idle release while sessionAffinity is pinned', async () => {
      const ctx = new Context();
      await provider(randomUUID(), ctx);
      const runtime: ClusterRuntime = {
        open: async () => {},
        busy: () => false,
        activeRuns: () => 0,
        close: async () => {},
        fence: async () => {},
      };
      const cluster = new Cluster(
        ctx,
        resolveConfig({
          provider: 'external',
          nodeId: 'A',
          nodeUrl: 'http://node-a:9100',
          secret: 'a'.repeat(32),
          sessionAffinity: 'pinned',
        }),
        runtime,
      );
      clusters.push(cluster);
      await cluster.start();
      const { owner } = await cluster.route('session');
      (await cluster.admit(owner))();
      await expect(cluster.release('session')).rejects.toMatchObject({
        code: 'session-pinned',
      });
    });

    it('reassigns an expired reservation without fencing a process that never opened the Session', async () => {
      const value = await provider();
      await value.register(node('A'), 30_000);
      await value.register(node('B'), 30_000);
      const reserved = await value.acquire('unopened', ['A'], 50);
      expect(reserved.phase).toBe('reserved');
      await delay(70);
      const fresh = await value.acquire('unopened', ['B'], 30_000);
      expect(fresh.nodeId).toBe('B');
      expect(fresh.generation).toBe(2);
      expect(await value.renew(reserved, 30_000)).toBeUndefined();
    });

    it('expires abandoned reservation capacity without retaining stale counters', async () => {
      const value = await provider();
      await value.register({ ...node('A'), maxSessions: 1 }, 30_000);
      await value.acquire('abandoned', ['A'], 30);
      await expect(value.acquire('fresh', ['A'], 30_000)).rejects.toMatchObject({
        code: 'no-node-capacity',
      });
      await delay(50);
      expect((await value.acquire('fresh', ['A'], 30_000)).nodeId).toBe('A');
    });

    it('loads the Cordis class Provider and injects it after connection readiness', async () => {
      const ctx = new Context();
      let injected = false;
      backend.install(ctx, randomUUID());
      ctx.inject(['clusterProvider'], (scope) => {
        scope.effect(async () => {
          await scope.clusterProvider.register(node('injected'), 30_000);
          injected = true;
          return () => {};
        });
      });
      try {
        await until(() => injected);
        expect((await ctx.get('clusterProvider')!.nodes())[0]?.id).toBe('injected');
      } finally {
        await ctx.fiber.dispose();
      }
    });

    it('keeps node heartbeats running while a slow handle is being disposed', async () => {
      const ctx = new Context();
      await provider(randomUUID(), ctx);
      let finish!: () => void;
      const disposal = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const runtime: ClusterRuntime = {
        open: async () => {},
        busy: () => false,
        activeRuns: () => 0,
        close: () => disposal,
        fence: vi.fn(async () => {}),
      };
      const cluster = new Cluster(
        ctx,
        resolveConfig({
          provider: 'external',
          nodeId: 'A',
          nodeUrl: 'http://node-a:9100',
          secret: 'a'.repeat(32),
          sessionAffinity: 'migratable',
          heartbeatMs: 30,
          heartbeatTtlMs: 150,
          sessionAffinityMs: 20,
        }),
        runtime,
      );
      clusters.push(cluster);
      await cluster.start();
      const { owner } = await cluster.route('slow');
      (await cluster.admit(owner))();
      await until(async () => (await ctx.clusterProvider.get('slow'))?.phase === 'draining');
      await delay(200);
      expect(() => cluster.assertHealthy()).not.toThrow();
      expect(runtime.fence).not.toHaveBeenCalled();
      finish();
      await until(async () => (await ctx.clusterProvider.get('slow'))?.phase === 'released');
    });

    it('fences the runtime when its node lease disappears and refuses further work', async () => {
      const ctx = new Context();
      const value = await provider(randomUUID(), ctx);
      const runtime: ClusterRuntime = {
        open: async () => {},
        busy: () => true,
        activeRuns: () => 1,
        close: async () => {},
        fence: vi.fn(async () => {}),
      };
      const cluster = new Cluster(
        ctx,
        resolveConfig({
          provider: 'external',
          nodeId: 'A',
          nodeUrl: 'http://node-a:9100',
          secret: 'a'.repeat(32),
        }),
        runtime,
      );
      clusters.push(cluster);
      await cluster.start();
      await value.fenceNode('A', cluster.instanceId);
      await cluster.tick();
      expect(runtime.fence).toHaveBeenCalledOnce();
      await expect(cluster.route('new')).rejects.toMatchObject({ code: 'node-fenced' });
    });

    it('retries a failed Session open while renewing its existing assignment', async () => {
      const ctx = new Context();
      await provider(randomUUID(), ctx);
      const open = vi
        .fn()
        .mockRejectedValueOnce(new Error('storage temporarily unavailable'))
        .mockResolvedValue(undefined);
      const runtime: ClusterRuntime = {
        open,
        busy: () => false,
        activeRuns: () => 0,
        close: async () => {},
        fence: async () => {},
      };
      const cluster = new Cluster(
        ctx,
        resolveConfig({
          provider: 'external',
          nodeId: 'A',
          nodeUrl: 'http://node-a:9100',
          secret: 'a'.repeat(32),
        }),
        runtime,
      );
      clusters.push(cluster);
      await cluster.start();
      const { owner } = await cluster.route('retry');
      await expect(cluster.admit(owner)).rejects.toThrow('storage temporarily');
      await cluster.tick();
      (await cluster.admit(owner))();
      expect(open).toHaveBeenCalledTimes(2);
    });
  });
}
