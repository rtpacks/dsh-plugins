import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { runInNewContext } from 'node:vm';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClusterClient } from '../src/relay.ts';
import { resolveConfig } from '../src/config.ts';
import { bootstrapScript, CLIENT_PATH } from '../src/bootstrap.ts';

const cleanup: (() => Promise<void>)[] = [];
async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing server address');
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${address.port}`;
}
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function worker(id: string) {
  const requests: string[] = [];
  let members: { nodeId: string; url: string }[] = [];
  let alive = true;
  let interruptWrite = false;
  const sockets = new WebSocketServer({ noServer: true });
  const server = createServer((req, res) => {
    void (async () => {
      if (!alive) {
        res.writeHead(503);
        res.end();
        return;
      }
      if (req.url === '/cluster/members') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ nodeId: id, members }));
        return;
      }
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(Buffer.from(part));
      requests.push(Buffer.concat(parts).toString());
      if (interruptWrite) {
        req.socket.destroy();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ node: id, path: req.url, cookie: req.headers.cookie }));
    })().catch(() => res.destroy());
  });
  server.on('upgrade', (req, socket, head) => {
    if (!alive) {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) =>
      ws.on('message', (data) => ws.send(data.toString())),
    );
  });
  const url = await listen(server);
  members = [{ nodeId: id, url }];
  cleanup.push(async () => {
    for (const ws of sockets.clients) ws.terminate();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  });
  return {
    url,
    requests,
    members: (value: typeof members) => {
      members = value;
    },
    fail: () => {
      alive = false;
      for (const ws of sockets.clients) ws.terminate();
    },
    interrupt: () => {
      interruptWrite = true;
    },
  };
}

async function local(client: ClusterClient) {
  const server = createServer((req, res) => {
    void client.http(req, res);
  });
  server.on('upgrade', (req, socket, head) => {
    void client.upgrade(req, socket, head);
  });
  const url = await listen(server);
  cleanup.push(() => client.close());
  return url;
}

describe('cluster client', () => {
  it.each([
    ['http://localhost:3080/', 'http://localhost:3080/', 'ws:'],
    ['http://localhost:3080/ui/', 'http://localhost:3080/ui/', 'ws:'],
    ['https://app.example/ui/index.html', 'https://app.example/ui/', 'wss:'],
    ['https://app.example/apps/luwu/', 'https://app.example/apps/luwu/', 'wss:'],
  ])(
    'preserves the DSH document mount at %s for API and WebSocket',
    async (baseURI, mount, wsProtocol) => {
      const calls: unknown[] = [];
      const fetch = vi.fn(async (url: unknown) => {
        calls.push(url);
        return new Response('{}');
      });
      class Socket {
        constructor(readonly url: URL) {
          calls.push(url);
        }
      }
      const globals = {
        document: { baseURI },
        URL,
        fetch,
        WebSocket: Socket,
      };
      runInNewContext(bootstrapScript(), globals);
      const transport = (
        globals as typeof globals & {
          __DSH_TRANSPORT__: {
            fetch(input: string, init: object): Promise<Response>;
            createWebSocket(url: string): unknown;
          };
        }
      ).__DSH_TRANSPORT__;
      const init = { method: 'POST', body: '{"id":"one"}' };
      await transport.fetch('api/session/create?request=one', init);
      const socketUrl = new URL('api/remote.mux?stream=one', mount);
      socketUrl.protocol = wsProtocol;
      transport.createWebSocket(socketUrl.href);
      expect(String(calls[0])).toBe(
        `${mount}${CLIENT_PATH.slice(1)}/api/session/create?request=one`,
      );
      expect(String(calls[1])).toBe(
        `${mount.replace(/^https?:/, wsProtocol)}${CLIENT_PATH.slice(1)}/api/remote.mux?stream=one`,
      );
      expect(fetch).toHaveBeenCalledWith(expect.any(URL), init);
      expect(globals.fetch).toBe(fetch);
      expect(() => transport.fetch('https://other.example/api/session/create', {})).toThrow(
        'only the official API',
      );
    },
  );

  it('rejects empty members, credentials and invalid timeouts', () => {
    expect(() => resolveConfig({ members: [] })).toThrow('at least one');
    expect(() => resolveConfig({ members: ['http://u:p@worker:3081'] })).toThrow(
      'without credentials',
    );
    expect(() => resolveConfig({ members: ['http://worker:3081/path'] })).toThrow(
      'without credentials',
    );
    expect(() => resolveConfig({ members: ['http://worker:3081'], connectTimeoutMs: 0 })).toThrow(
      'positive',
    );
  });

  it('discovers workers from one seed and selects another entry after the seed fails', async () => {
    const a = await worker('A');
    const b = await worker('B');
    a.members([
      { nodeId: 'A', url: a.url },
      { nodeId: 'B', url: b.url },
    ]);
    const client = new ClusterClient(resolveConfig({ members: [a.url] }));
    const url = await local(client);
    const response = await fetch(`${url}${CLIENT_PATH}/api/session/create`, {
      method: 'POST',
      body: 'create-1',
      headers: { cookie: 'local-owner=private' },
    });
    expect(await response.json()).toEqual({ node: 'A', path: '/api/session/create' });
    expect(client.status().members).toContain(b.url);
    a.fail();
    const next = await fetch(`${url}${CLIENT_PATH}/api/session/state`, {
      method: 'POST',
      body: 'same-session',
    });
    expect((await next.json()).node).toBe('B');
    expect(b.requests).toEqual(['same-session']);
  });

  it('reports unavailable instead of falling back to the local DSH', async () => {
    const a = await worker('A');
    a.fail();
    const client = new ClusterClient(resolveConfig({ members: [a.url] }));
    const url = await local(client);
    const response = await fetch(`${url}${CLIENT_PATH}/api/session/create`, {
      method: 'POST',
      body: 'create',
    });
    expect(response.status).toBe(503);
    expect(a.requests).toHaveLength(0);
  });

  it('does not replay a write with an unknown outcome at a different entry', async () => {
    const a = await worker('A');
    const b = await worker('B');
    a.interrupt();
    const client = new ClusterClient(resolveConfig({ members: [a.url, b.url] }));
    const url = await local(client);
    const response = await fetch(`${url}${CLIENT_PATH}/api/session/prompt`, {
      method: 'POST',
      body: 'prompt-once',
    });
    expect(response.status).toBe(503);
    expect(a.requests).toEqual(['prompt-once']);
    expect(b.requests).toHaveLength(0);
  });

  it('forwards native mux frames and closes connections when the selected entry changes', async () => {
    const a = await worker('A');
    const b = await worker('B');
    a.members([
      { nodeId: 'A', url: a.url },
      { nodeId: 'B', url: b.url },
    ]);
    const client = new ClusterClient(resolveConfig({ members: [a.url] }));
    const url = await local(client);
    const ws = new WebSocket(`${url.replace('http:', 'ws:')}${CLIENT_PATH}/api/remote.mux`);
    ws.on('error', () => {});
    cleanup.push(async () => {
      ws.terminate();
    });
    await once(ws, 'open');
    const message = once(ws, 'message');
    ws.send('{"type":"open","streamId":"one"}');
    expect(String((await message)[0])).toBe('{"type":"open","streamId":"one"}');
    const closed = once(ws, 'close');
    a.fail();
    await client.select();
    await closed;
    expect(client.status().member).toBe(b.url);
  });
});
