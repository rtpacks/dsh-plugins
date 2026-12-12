import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Context } from '@deepseek-ai/cordis';
import { WebSocket, WebSocketServer } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installConnection,
  type ConnectionHandle,
} from '@deepseek-ai/dsh-client-connection/client';
import { apply as installGateway } from '@deepseek-ai/dsh-api-gateway/client';
import { Cluster, type ClusterRuntime } from '../src/cluster.ts';
import { resolveConfig } from '../src/config.ts';
import type { ClusterProvider } from '../src/provider.ts';
import { redisBackend, pgBackend } from './backends.ts';
import type { ProviderTestBackend } from './provider-contract.ts';
import { object, record, type JsonObject } from '../src/routing.ts';
import { ClusterTransport } from '../src/transport.ts';
import { port, pgAvailable, redisAvailable, until } from './helpers.ts';
import { ClusterClient } from '../../dsh-cluster-client/src/relay.ts';
import { resolveConfig as clientConfig } from '../../dsh-cluster-client/src/config.ts';

interface Backend {
  origin: string;
  approvals: { clientId: unknown; eventId: unknown }[];
  emit(sessionId: string, value: unknown): void;
  stop(): Promise<void>;
}

async function nativeBackend(id: string): Promise<Backend> {
  const sockets = new WebSocketServer({ noServer: true });
  const follows = new Map<WebSocket, { streamId: string; sessionId: string }>();
  const events = new Map<WebSocket, { streamId: string; clientId: string }>();
  const approvals: Backend['approvals'] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const parts: Buffer[] = [];
      for await (const chunk of req) parts.push(Buffer.from(chunk as Uint8Array));
      const bytes = Buffer.concat(parts);
      if (req.url?.startsWith('/api/example/v1/rows')) {
        res.setHeader('content-type', 'application/octet-stream');
        res.setHeader('x-test-native', id);
        res.end(bytes);
        return;
      }
      if (req.url?.startsWith('/api/session/uploadFileBinary')) {
        res.end(bytes);
        return;
      }
      const rpc = record(JSON.parse(bytes.toString()) as unknown, 'test RPC');
      const args = record(record(rpc.payload, 'payload').args, 'args');
      const input = object(args.request) ? args.request : {};
      let value: unknown = { node: id, sessionId: input.sessionId ?? args.target };
      if (rpc.method === 'session/list')
        value = { items: [{ sessionId: `stored-${id}`, title: id }] };
      if (rpc.method === '$events/result') {
        approvals.push({ clientId: args.clientId, eventId: args.eventId });
        value = {};
      }
      if (rpc.method === 'test/approval') {
        for (const [socket, subscription] of events)
          socket.send(
            JSON.stringify({
              type: 'item',
              streamId: subscription.streamId,
              value: {
                type: 'waterfall',
                event: 'approval/request',
                agentId: input.sessionId,
                eventId: `approval-${id}`,
                request: {},
              },
            }),
          );
      }
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({ type: 'server-response', rpcId: rpc.rpcId, result: { ok: true, value } }),
      );
    })().catch((error: unknown) => {
      res.statusCode = 500;
      res.end(String(error));
    });
  });
  server.on('upgrade', (req, socket, head) =>
    sockets.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (raw) => {
        const frame = record(JSON.parse(raw.toString()) as unknown, 'test frame');
        if (frame.type === 'cancel') {
          follows.delete(ws);
          events.delete(ws);
          return;
        }
        if (frame.type !== 'open') return;
        const payload = record(frame.payload, 'payload');
        const args = record(payload.args, 'args');
        const request = object(args.request) ? args.request : {};
        if (frame.endpoint === '$events') {
          const clientId = `client-${id}-${randomUUID()}`;
          events.set(ws, { streamId: String(frame.streamId), clientId });
          ws.send(
            JSON.stringify({
              type: 'item',
              streamId: frame.streamId,
              value: { type: 'ready', clientId, host: { home: '/home/test' } },
            }),
          );
        } else if (frame.endpoint === 'session/control') {
          ws.send(
            JSON.stringify({
              type: 'item',
              streamId: frame.streamId,
              value: {
                type: 'baseline',
                value: { projections: { [`stored-${id}`]: { asOfSeq: 0, values: {} } } },
              },
            }),
          );
        } else {
          const sessionId =
            frame.endpoint === 'test/scopedFollow'
              ? String(args.target)
              : String(record(request.address, 'address').sessionId);
          follows.set(ws, { streamId: String(frame.streamId), sessionId });
          ws.send(
            JSON.stringify({
              type: 'item',
              streamId: frame.streamId,
              value: { type: 'snapshot', node: id, sessionId, cursor: 0 },
            }),
          );
        }
      });
      ws.on('close', () => {
        follows.delete(ws);
        events.delete(ws);
      });
    }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    approvals,
    emit: (sessionId, value) => {
      for (const [socket, stream] of follows)
        if (stream.sessionId === sessionId)
          socket.send(JSON.stringify({ type: 'item', streamId: stream.streamId, value }));
    },
    stop: async () => {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      await closeServer(server);
    },
  };
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

for (const backendType of [
  { label: 'Redis', available: redisAvailable, start: redisBackend },
  { label: 'PostgreSQL', available: pgAvailable, start: pgBackend },
]) {
  describe.skipIf(!backendType.available)(
    `${backendType.label} multi-node HTTP and native Remote mux transport`,
    () => {
      let backend: ProviderTestBackend;
      const clusterNodes: {
        id: string;
        origin: string;
        cluster: Cluster;
        transport: ClusterTransport;
        provider: ClusterProvider;
        backend: Backend;
      }[] = [];
      const clients: WebSocket[] = [];
      beforeAll(async () => {
        backend = await backendType.start();
      });
      afterAll(async () => {
        await backend.stop();
      });
      beforeEach(async () => {
        const namespace = randomUUID();
        for (const id of ['A', 'B', 'C']) {
          const ctx = new Context();
          const provider = await backend.create(ctx, namespace);
          const origin = `http://127.0.0.1:${await port()}`;
          const config = resolveConfig({
            provider: 'external',
            nodeId: id,
            nodeUrl: origin,
            secret: 'a'.repeat(32),
            sessionAffinity: 'migratable',
            heartbeatMs: 100,
            heartbeatTtlMs: 1000,
          });
          const runtime: ClusterRuntime = {
            open: async () => {},
            busy: () => false,
            activeRuns: () => 0,
            close: async () => {},
            fence: async () => {},
          };
          const cluster = new Cluster(ctx, config, runtime);
          await cluster.start();
          const native = await nativeBackend(id);
          const transport = new ClusterTransport(cluster, config, {
            origin: () => native.origin,
            cookie: async () => '',
            descriptor: (endpoint) =>
              endpoint.startsWith('test/scoped')
                ? {
                    invocation: { kind: 'direct' },
                    parameters: [{ source: 'lookup', lookup: 'agent', wire: 'target' }],
                  }
                : undefined,
          });
          clusterNodes.push({ id, origin, cluster, transport, provider, backend: native });
        }
        await Promise.all(clusterNodes.map((node) => node.transport.listen()));
      });
      afterEach(async () => {
        vi.restoreAllMocks();
        for (const socket of clients.splice(0)) socket.terminate();
        await Promise.all(clusterNodes.map((node) => node.transport.close()));
        await Promise.all(clusterNodes.map((node) => node.cluster.close()));
        await Promise.all(clusterNodes.map((node) => node.provider.close()));
        await Promise.all(clusterNodes.splice(0).map((node) => node.backend.stop()));
      });

      async function rpc(index: number, method: string, input: JsonObject, rawArgs = false) {
        const response = await fetch(`${clusterNodes[index]!.origin}/api/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-request',
            rpcId: randomUUID(),
            method,
            payload: { args: rawArgs ? input : { request: input } },
          }),
        });
        const body = record(await response.json(), 'response');
        expect(response.status, JSON.stringify(body)).toBe(200);
        return { response, body, value: record(record(body.result, 'result').value, 'value') };
      }

      async function connect(index: number) {
        const ws = new WebSocket(
          `${clusterNodes[index]!.origin.replace('http:', 'ws:')}/api/remote.mux`,
        );
        clients.push(ws);
        const frames: JsonObject[] = [];
        ws.on('message', (raw) =>
          frames.push(record(JSON.parse(raw.toString()) as unknown, 'frame')),
        );
        await once(ws, 'open');
        return {
          ws,
          frames,
          open: (streamId: string, endpoint: string, request?: JsonObject) =>
            ws.send(
              JSON.stringify({
                type: 'open',
                streamId,
                endpoint,
                payload: { args: request ? { request } : {} },
              }),
            ),
        };
      }

      it('distributes Sessions, routes every ingress to the same owner, and merges the catalog', async () => {
        const first = await rpc(2, 'session/create', {});
        const second = await rpc(0, 'session/create', {});
        expect(first.response.headers.get('x-dsh-cluster-node')).not.toBe(
          second.response.headers.get('x-dsh-cluster-node'),
        );
        const replies = await Promise.all(
          [0, 1, 2].map((index) =>
            rpc(index, 'session/state', { sessionId: first.value.sessionId }),
          ),
        );
        expect(new Set(replies.map((reply) => reply.value.node)).size).toBe(1);
        const catalog = await rpc(1, 'session/list', {}, true);
        expect(catalog.value.items).toHaveLength(3);
      });

      it('advertises healthy members without exposing coordination or ownership credentials', async () => {
        const response = await fetch(`${clusterNodes[0]!.origin}/cluster/members`);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          nodeId: 'A',
          members: expect.arrayContaining(
            clusterNodes.map((node) => ({ nodeId: node.id, url: node.origin })),
          ),
        });
      });

      it('routes descriptor-scoped RPC and streams to the Session owner from every ingress', async () => {
        const created = await rpc(0, 'session/create', {});
        const sessionId = created.value.sessionId;
        for (const node of clusterNodes) {
          const response = await fetch(`${node.origin}/api/test/scoped`, {
            method: 'POST',
            body: JSON.stringify({
              type: 'client-request',
              rpcId: randomUUID(),
              method: 'test/scoped',
              payload: { args: { target: sessionId } },
            }),
          });
          const value = record(await response.json(), 'scoped response');
          expect(response.headers.get('x-dsh-cluster-node')).toBe(created.value.node);
          expect(record(value.result, 'result').value).toEqual(created.value);
        }
        const page = await connect(2);
        page.ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'scoped',
            endpoint: 'test/scopedFollow',
            payload: { args: { target: sessionId } },
          }),
        );
        await until(() => page.frames.length > 0);
        expect(page.frames[0]!.value).toMatchObject({ node: created.value.node, sessionId });
      });

      it('preserves plugin HTTP bodies without treating them as Gateway RPC envelopes', async () => {
        for (const body of [
          Buffer.from('{"page":1,"query":"会话"}'),
          Buffer.from([0, 255, 1, 128]),
        ]) {
          const response = await fetch(`${clusterNodes[1]!.origin}/api/example/v1/rows?limit=20`, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body,
          });
          expect(response.status).toBe(200);
          expect(response.headers.get('x-test-native')).toBe('B');
          expect(Buffer.from(await response.arrayBuffer())).toEqual(body);
        }
        const invalidRpc = await fetch(`${clusterNodes[1]!.origin}/api/session/prompt`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: 'not-an-envelope' }),
        });
        expect(invalidRpc.status).toBe(400);
      });

      it('routes a client-only machine to workers and lets a machine running both roles execute', async () => {
        const client = new ClusterClient(clientConfig({ members: [clusterNodes[1]!.origin] }));
        const server = createServer((req, res) => {
          void client.http(req, res);
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/__dsh_cluster_client`;
        try {
          const owners: unknown[] = [];
          for (let i = 0; i < 3; i++) {
            const response = await fetch(`${url}/api/session/create`, {
              method: 'POST',
              body: JSON.stringify({
                type: 'client-request',
                rpcId: randomUUID(),
                method: 'session/create',
                payload: { args: { request: {} } },
              }),
            });
            const body = record(await response.json(), 'client response');
            owners.push(record(record(body.result, 'result').value, 'value').node);
          }
          expect(new Set(owners)).toEqual(new Set(['A', 'B', 'C']));
          expect(client.status().members).toHaveLength(3);
          // The local UI can live on B itself; its client still uses the same cluster placement.
          expect(owners).toContain('B');
        } finally {
          await client.close();
          await closeServer(server);
        }
      });

      it('routes two Sessions inside one WebSocket to different execution nodes', async () => {
        const a = await rpc(0, 'session/create', {});
        const b = await rpc(0, 'session/create', {});
        const page = await connect(2);
        page.open('first', 'session/follow', {
          address: { kind: 'session', sessionId: a.value.sessionId },
        });
        page.open('second', 'session/follow', {
          address: { kind: 'session', sessionId: b.value.sessionId },
        });
        await until(() => page.frames.length >= 2);
        const first = record(
          page.frames.find((frame) => frame.streamId === 'first')?.value,
          'first snapshot',
        );
        const second = record(
          page.frames.find((frame) => frame.streamId === 'second')?.value,
          'second snapshot',
        );
        expect(first.node).toBe(a.value.node);
        expect(second.node).toBe(b.value.node);
        expect(first.node).not.toBe(second.node);
      });

      it('fans out approvals and routes an answer arriving at another ingress to its native client', async () => {
        const session = await rpc(0, 'session/create', {});
        const page = await connect(1);
        page.open('events', '$events');
        const ready = await until(() =>
          page.frames.find((frame) => object(frame.value) && frame.value.type === 'ready'),
        );
        await rpc(2, 'test/approval', { sessionId: session.value.sessionId });
        const approval = await until(() =>
          page.frames.find((frame) => object(frame.value) && frame.value.type === 'waterfall'),
        );
        const value = record(approval.value, 'approval');
        const opening = record(ready.value, 'ready');
        await rpc(
          2,
          '$events/result',
          {
            clientId: opening.clientId,
            eventId: value.eventId,
            outcome: { kind: 'result', value: 'allowed-once' },
          },
          true,
        );
        const owner = clusterNodes.find((node) => node.id === session.value.node)!;
        expect(owner.backend.approvals).toHaveLength(1);
        expect(owner.backend.approvals[0]?.clientId).toMatch(new RegExp(`^client-${owner.id}-`));
        expect(owner.backend.approvals[0]?.eventId).toBe(`approval-${owner.id}`);
        expect(
          clusterNodes
            .filter((node) => node !== owner)
            .every((node) => node.backend.approvals.length === 0),
        ).toBe(true);
      });

      it('keeps independent pages subscribed after one closes and merges control baselines', async () => {
        const session = await rpc(0, 'session/create', {});
        const a = await connect(0);
        const b = await connect(2);
        for (const page of [a, b])
          page.open('follow', 'session/follow', {
            address: { kind: 'session', sessionId: session.value.sessionId },
          });
        await until(() => a.frames.length && b.frames.length);
        a.ws.close();
        await once(a.ws, 'close');
        clusterNodes
          .find((node) => node.id === session.value.node)!
          .backend.emit(String(session.value.sessionId), {
            type: 'event',
            seq: 1,
            text: 'still executing',
          });
        await until(() =>
          b.frames.some((frame) => object(frame.value) && frame.value.text === 'still executing'),
        );
        b.open('control', 'session/control');
        const control = await until(() => b.frames.find((frame) => frame.streamId === 'control'));
        expect(
          Object.keys(
            record(record(control.value, 'baseline').value, 'value').projections as JsonObject,
          ),
        ).toHaveLength(3);
      });

      it('streams binary uploads to the Session owner and rejects forged internal requests', async () => {
        const session = await rpc(0, 'session/create', {});
        const bytes = Buffer.from('binary\u0000file\u00ff');
        const response = await fetch(
          `${clusterNodes[2]!.origin}/api/session/uploadFileBinary?sessionId=${String(session.value.sessionId)}&name=test.bin`,
          { method: 'POST', body: bytes },
        );
        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
        const forged = await fetch(`${clusterNodes[0]!.origin}/__dsh_cluster/rpc`, {
          method: 'POST',
          body: '{}',
        });
        expect(forged.status).toBe(403);
        const mismatched = await fetch(`${clusterNodes[0]!.origin}/api/session/cancel`, {
          method: 'POST',
          body: JSON.stringify({
            type: 'client-request',
            rpcId: 'r',
            method: 'session/prompt',
            payload: { args: {} },
          }),
        });
        expect(mismatched.status).toBe(400);
      });

      it('recovers official Connection readiness and subscriptions at a surviving ingress after member loss', async () => {
        const session = await rpc(0, 'session/create', {});
        const owner = clusterNodes.find((node) => node.id === session.value.node)!;
        const ingressIndex = owner.id === 'B' ? 2 : 1;
        const ingress = clusterNodes[ingressIndex]!;
        const ctx = new Context();
        installConnection(ctx, {
          interactions: 'answer',
          transport: {
            streamBaseUrl: ingress.origin + '/',
            createWebSocket: (url) => new globalThis.WebSocket(url),
          },
          recovery: { backoffBaseMs: 25, backoffMaxMs: 100 },
        });
        installGateway(ctx);
        const connection = ctx.get('connection') as unknown as ConnectionHandle;
        try {
          await until(() => connection.state.getSnapshot() === 'connected');
          const firstGeneration = connection.generation.getSnapshot()!.id;
          const page = await connect(ingressIndex);
          page.open('follow', 'session/follow', {
            address: { kind: 'session', sessionId: session.value.sessionId },
          });
          page.open('control', 'session/control');
          await until(() => page.frames.length >= 2);
          const closed = once(page.ws, 'close');
          // The worker stops responding and reporting heartbeats. Actual process
          // SIGKILL/SIGSTOP is covered separately by the real DSH recovery check.
          vi.spyOn(owner.cluster, 'tick').mockResolvedValue(undefined);
          await owner.transport.close();
          const [code] = await closed;
          expect(code).toBe(1012);
          expect(page.frames.some((frame) => frame.type === 'error')).toBe(false);
          await until(async () => !(await ingress.provider.nodes()).some((n) => n.id === owner.id));
          await until(
            () =>
              connection.state.getSnapshot() === 'connected' &&
              (connection.generation.getSnapshot()?.id ?? 0) > firstGeneration,
          );
          const restored = await rpc(ingressIndex, 'session/state', {
            sessionId: session.value.sessionId,
          });
          expect(restored.value.node).not.toBe(owner.id);
          const replacement = await connect(ingressIndex);
          replacement.open('follow', 'session/follow', {
            address: { kind: 'session', sessionId: session.value.sessionId },
          });
          replacement.open('control', 'session/control');
          await until(() => replacement.frames.length >= 2);
          expect(replacement.frames.find((f) => f.streamId === 'follow')?.value).toMatchObject({
            node: restored.value.node,
            sessionId: session.value.sessionId,
          });
          const baseline = record(
            replacement.frames.find((f) => f.streamId === 'control')?.value,
            'baseline',
          );
          expect(
            Object.keys(record(baseline.value, 'value').projections as JsonObject),
          ).toHaveLength(2);
          // Takeover can retire the instance after the heartbeat topology update,
          // causing one more generation change. Require a settled connection,
          // rather than dereferencing a generation between those transitions.
          await until(async () => {
            const generation = connection.generation.getSnapshot()?.id;
            if (connection.state.getSnapshot() !== 'connected' || generation === undefined)
              return false;
            await new Promise((resolve) => setTimeout(resolve, 250));
            return (
              connection.state.getSnapshot() === 'connected' &&
              connection.generation.getSnapshot()?.id === generation
            );
          });
        } finally {
          await ctx.fiber.dispose();
        }
      });
    },
  );
}
