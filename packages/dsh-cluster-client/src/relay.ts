import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import httpProxy from 'http-proxy';
import { WebSocket, WebSocketServer } from 'ws';
import { CLIENT_PATH, memberUrl, type ResolvedConfig } from './config.ts';

interface MemberReply {
  nodeId: string;
  members: { nodeId: string; url: string }[];
}

function parseMembers(value: unknown): MemberReply {
  if (!value || typeof value !== 'object') throw new Error('invalid cluster member reply');
  const input = value as Partial<MemberReply>;
  if (
    typeof input.nodeId !== 'string' ||
    !Array.isArray(input.members) ||
    !input.members.length ||
    input.members.length > 1024
  )
    throw new Error('invalid cluster member reply');
  return {
    nodeId: input.nodeId,
    members: input.members.map((member) => {
      if (!member || typeof member.nodeId !== 'string') throw new Error('invalid cluster member');
      return { nodeId: member.nodeId, url: memberUrl(member.url) };
    }),
  };
}

/** Local carrier relay. All session requests stay in the selected remote cluster. */
export class ClusterClient {
  private readonly proxy = httpProxy.createProxyServer({ changeOrigin: true, xfwd: false });
  private readonly acceptor: WebSocketServer;
  private readonly sockets = new Set<WebSocket>();
  private readonly links = new Map<WebSocket, WebSocket>();
  private readonly requests = new Set<AbortController>();
  private candidates: string[];
  private active: string | undefined;
  private selecting: Promise<string> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(readonly config: ResolvedConfig) {
    this.candidates = [...config.members];
    this.acceptor = new WebSocketServer({ noServer: true, maxPayload: config.maxSocketBytes });
    this.proxy.on('error', () => {});
  }

  start(): void {
    this.timer = setInterval(() => {
      void this.select().catch(() => {});
    }, this.config.heartbeatMs);
    this.timer.unref();
  }

  status(): { connected: boolean; member: string | undefined; members: string[] } {
    return {
      connected: this.active !== undefined,
      member: this.active,
      members: [...this.candidates],
    };
  }

  private setActive(value: string | undefined): void {
    if (this.active === value) return;
    this.active = value;
    // All logical streams reconnect together; approvals and snapshots share one generation.
    for (const socket of this.sockets) socket.close(1012, 'cluster entry changed; reconnect');
  }

  select(): Promise<string> {
    if (this.closed) return Promise.reject(new Error('cluster client is closed'));
    this.selecting ??= this.discover().finally(() => {
      this.selecting = undefined;
    });
    return this.selecting;
  }

  private async discover(): Promise<string> {
    const addresses = [
      ...new Set([
        ...(this.active ? [this.active] : []),
        ...this.candidates,
        ...this.config.members,
      ]),
    ];
    for (const address of addresses) {
      const controller = new AbortController();
      this.requests.add(controller);
      try {
        const response = await fetch(`${address}/cluster/members`, {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(this.config.connectTimeoutMs),
          ]),
          redirect: 'error',
        });
        if (!response.ok) throw new Error('cluster entry unavailable');
        const reply = parseMembers(await response.json());
        if (this.closed) throw new Error('cluster client is closed');
        this.candidates = [
          ...new Set([...reply.members.map((member) => member.url), ...this.config.members]),
        ];
        this.setActive(address);
        return address;
      } catch {
        if (this.closed) break;
      } finally {
        this.requests.delete(controller);
      }
    }
    this.setActive(undefined);
    throw new Error('no cluster entry is available');
  }

  private failed(address: string): void {
    if (this.active === address) this.setActive(undefined);
    this.candidates = [...this.candidates.filter((candidate) => candidate !== address), address];
  }

  async http(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://client');
      if (url.pathname === `${CLIENT_PATH}/status` && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(this.status()));
        return;
      }
      if (!url.pathname.startsWith(`${CLIENT_PATH}/api/`)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const target = await this.select();
      if (res.destroyed || req.destroyed) return;
      req.url = url.pathname.slice(CLIENT_PATH.length) + url.search;
      delete req.headers.cookie;
      delete req.headers.authorization;
      delete req.headers['x-dsh-cluster'];
      delete req.headers['x-dsh-cluster-raw'];
      req.headers.origin = target;
      await new Promise<void>((resolve) => {
        res.once('finish', resolve);
        res.once('close', resolve);
        this.proxy.web(req, res, { target }, () => {
          this.failed(target);
          // A write might already have reached the worker: never replay it here.
          this.fail(res, 'cluster request interrupted; retry with the original request identifier');
          resolve();
        });
      });
    } catch (error) {
      this.fail(res, error instanceof Error ? error.message : String(error));
    }
  }

  async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    let target: string;
    try {
      target = await this.select();
    } catch {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    if (this.closed || socket.destroyed) {
      socket.destroy();
      return;
    }
    this.acceptor.handleUpgrade(req, socket, head, (down) => {
      this.sockets.add(down);
      const up = new WebSocket(`${target.replace(/^http/, 'ws')}/api/remote.mux`, {
        origin: target,
        maxPayload: this.config.maxSocketBytes,
        handshakeTimeout: this.config.connectTimeoutMs,
      });
      this.links.set(down, up);
      const pending: string[] = [];
      let bytes = 0;
      const stop = (): void => {
        this.sockets.delete(down);
        this.links.delete(down);
        if (up.readyState === WebSocket.OPEN) up.close();
        else up.terminate();
      };
      down.on('error', stop);
      down.once('close', stop);
      down.on('pong', () => {
        if (up.readyState === WebSocket.OPEN) up.pong();
      });
      up.on('ping', () => {
        if (down.readyState === WebSocket.OPEN) down.ping();
      });
      down.on('message', (data, binary) => {
        if (binary) {
          down.close(1003, 'text frames required');
          return;
        }
        const text = data.toString();
        if (up.readyState === WebSocket.OPEN) this.send(up, text);
        else if (up.readyState === WebSocket.CONNECTING) {
          bytes += Buffer.byteLength(text);
          if (bytes > this.config.maxSocketBytes) {
            down.close(1013, 'uplink backlog exceeded');
            return;
          }
          pending.push(text);
        }
      });
      up.once('open', () => {
        if (down.readyState !== WebSocket.OPEN) {
          stop();
          return;
        }
        for (const text of pending) this.send(up, text);
        pending.length = 0;
        bytes = 0;
      });
      up.on('message', (data, binary) => {
        if (binary) {
          down.close(1003, 'text frames required');
          return;
        }
        this.send(down, data.toString());
      });
      up.once('error', () => {
        this.failed(target);
        down.close(1012, 'cluster entry disconnected');
      });
      up.once('close', () => {
        down.close(1012, 'cluster stream disconnected; reconnect');
      });
    });
  }

  private send(socket: WebSocket, text: string): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount + Buffer.byteLength(text) > this.config.maxSocketBytes) {
      socket.close(1013, 'slow connection; reconnect');
      return;
    }
    socket.send(text, (error) => {
      if (error) socket.terminate();
    });
  }

  private fail(res: ServerResponse, message: string): void {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ error: { code: 'cluster-unavailable', message } }));
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    for (const request of this.requests) request.abort();
    for (const [down, up] of this.links) {
      down.terminate();
      up.terminate();
    }
    this.sockets.clear();
    this.links.clear();
    this.proxy.close();
    await new Promise<void>((resolve) => this.acceptor.close(() => resolve()));
  }
}
