import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import httpProxy from 'http-proxy';
import { WebSocket, WebSocketServer } from 'ws';
import type { Cluster, SessionOpenOptions } from './cluster.ts';
import type { ResolvedConfig } from './config.ts';
import { ClusterError, type ClusterNode, type SessionOwnership } from './provider.ts';
import {
  object,
  parseRpc,
  prepareCreate,
  record,
  sessionOf,
  Signer,
  validId,
  type JsonObject,
  type RpcRequest,
  type SessionRouteDescriptor,
} from './routing.ts';
import { MuxConnection } from './mux.ts';

const INTERNAL = '/__dsh_cluster';
const MUX = '/api/remote.mux';

export interface NativeBackend {
  origin(): string;
  cookie(): Promise<string>;
  descriptor?(endpoint: string): SessionRouteDescriptor | undefined;
}

/** HTTP ingress/relay plus per-logical-stream WebSocket routing. */
export class ClusterTransport {
  readonly signer: Signer;
  private readonly server = createServer((req, res) => {
    void this.http(req, res).catch((error: unknown) => this.fail(res, error));
  });
  private readonly sockets: WebSocketServer;
  private readonly connections = new Set<MuxConnection>();
  private readonly proxy = httpProxy.createProxyServer({
    ws: true,
    changeOrigin: true,
    xfwd: false,
  });
  private readonly stopInvalidation;
  private topologyTimer: NodeJS.Timeout | undefined;
  private topology: string | undefined;
  private topologyCheck = false;

  constructor(
    readonly cluster: Cluster,
    readonly config: ResolvedConfig,
    readonly native: NativeBackend,
  ) {
    this.signer = new Signer(config.secret);
    this.sockets = new WebSocketServer({ noServer: true, maxPayload: config.maxSocketBytes });
    this.proxy.on('error', () => {
      /* Each operation owns its response/error callback. */
    });
    this.server.on('upgrade', (req, socket, head) => {
      void this.upgrade(req, socket, head).catch((error: unknown) => {
        const status = error instanceof ClusterError ? error.status : 502;
        socket.end(`HTTP/1.1 ${status} Cluster Error\r\nConnection: close\r\n\r\n`);
      });
    });
    this.stopInvalidation = cluster.onInvalidate((id) => {
      for (const connection of this.connections) connection.invalidate(id);
    });
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.config.listen.port, this.config.listen.host, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    this.topology = (await this.cluster.nodes())
      .map((n) => `${n.id}:${n.instanceId}`)
      .sort()
      .join(',');
    this.topologyTimer = setInterval(() => {
      void this.checkTopology();
    }, this.config.heartbeatMs);
    this.topologyTimer.unref();
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  private async checkTopology(): Promise<void> {
    if (this.topologyCheck) return;
    this.topologyCheck = true;
    try {
      const value = (await this.cluster.nodes())
        .map((n) => `${n.id}:${n.instanceId}`)
        .sort()
        .join(',');
      if (this.topology !== value) {
        this.topology = value;
        for (const connection of this.connections) connection.invalidate();
      }
    } catch {
      /* Cluster watchdog separately closes all connections on lease loss. */
    } finally {
      this.topologyCheck = false;
    }
  }

  private origin(req: IncomingMessage): void {
    const value = req.headers.origin;
    if (value && !this.config.allowedOrigins.includes(value))
      throw new ClusterError('origin-forbidden', 'origin is not allowed', 403);
  }

  private auth(action: string, body: string, node: Pick<ClusterNode, 'id' | 'instanceId'>): string {
    return this.signer.seal({
      kind: 'relay',
      action,
      hash: createHash('sha256').update(body).digest('hex'),
      nodeId: node.id,
      instanceId: node.instanceId,
      at: Date.now(),
    });
  }

  private verify(req: IncomingMessage, action: string, body: string): void {
    const token = req.headers['x-dsh-cluster'];
    if (typeof token !== 'string')
      throw new ClusterError('relay-forbidden', 'missing node signature', 403);
    const claims = this.signer.open(token);
    if (
      claims.kind !== 'relay' ||
      claims.action !== action ||
      claims.nodeId !== this.config.nodeId ||
      claims.instanceId !== this.cluster.instanceId ||
      typeof claims.at !== 'number' ||
      Math.abs(Date.now() - claims.at) > this.config.requestTimeoutMs ||
      claims.hash !== createHash('sha256').update(body).digest('hex')
    )
      throw new ClusterError('relay-forbidden', 'stale or invalid node signature', 403);
  }

  private async body(req: IncomingMessage): Promise<string> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += bytes.length;
      if (size > this.config.maxBodyBytes)
        throw new ClusterError('body-too-large', 'RPC body exceeds configured limit', 413);
      chunks.push(bytes);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  private async http(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.cluster.assertHealthy();
    const url = new URL(req.url ?? '/', 'http://cluster');
    if (url.pathname.startsWith(INTERNAL)) {
      if (url.pathname.startsWith(`${INTERNAL}/raw/`)) {
        this.verify(req, 'raw', '');
        const token = req.headers['x-dsh-cluster-raw'];
        if (typeof token !== 'string')
          throw new ClusterError('relay-forbidden', 'missing raw relay context', 403);
        const claims = this.signer.open(token);
        const path = (req.url ?? '').slice(`${INTERNAL}/raw`.length);
        if (
          claims.kind !== 'raw' ||
          claims.path !== path ||
          claims.method !== req.method ||
          typeof claims.at !== 'number' ||
          Math.abs(Date.now() - claims.at) > this.config.requestTimeoutMs
        )
          throw new ClusterError('relay-forbidden', 'invalid raw relay context', 403);
        const owner = this.parseOwner(claims.owner);
        if (new URL(path, 'http://cluster').searchParams.get('sessionId') !== owner.sessionId)
          throw new ClusterError('session-mismatch', 'raw route differs from ownership', 409);
        const release = await this.cluster.admit(owner);
        try {
          req.url = path;
          await this.proxyNative(req, res);
        } finally {
          release();
        }
        return;
      }
      if (req.method !== 'POST' || url.pathname !== `${INTERNAL}/rpc`)
        throw new ClusterError('not-found', 'unknown internal route', 404);
      const body = await this.body(req);
      this.verify(req, 'rpc', body);
      const input = record(JSON.parse(body) as unknown, 'relay body');
      const request = record(input.request, 'request');
      const rpc = parseRpc(request, String(request.method));
      const owner = input.owner === undefined ? undefined : this.parseOwner(input.owner);
      const result = await this.localRpc(rpc, owner, this.abortFor(req, res));
      this.json(res, result);
      return;
    }
    this.origin(req);
    if (url.pathname === '/cluster/health' && req.method === 'GET') {
      this.json(res, { nodeId: this.config.nodeId, instanceId: this.cluster.instanceId });
      return;
    }
    if (url.pathname === '/cluster/members' && req.method === 'GET') {
      const nodes = await this.cluster.nodes();
      this.json(res, {
        nodeId: this.config.nodeId,
        members: nodes.map((node) => ({ nodeId: node.id, url: node.url })),
      });
      return;
    }
    if (
      req.method === 'POST' &&
      // The official Gateway claims namespace/method endpoints. Deeper plugin HTTP
      // paths keep their native handlers and bodies, including non-RPC JSON.
      /^\/api\/[^/]+\/[^/]+$/.test(url.pathname) &&
      url.pathname !== '/api/session/uploadFileBinary'
    ) {
      const endpoint = decodeURIComponent(url.pathname.slice('/api/'.length));
      const raw = await this.body(req);
      let decoded: unknown;
      try {
        decoded = JSON.parse(raw) as unknown;
      } catch {
        throw new ClusterError('bad-request', 'RPC body is not JSON', 400);
      }
      const request = parseRpc(decoded, endpoint);
      if (endpoint === 'session/fork')
        throw new ClusterError(
          'fork-not-supported',
          'native fork requires a cluster-owned AgentHandle adapter',
          409,
        );
      prepareCreate(request, this.config.workspaceRoot);
      const signal = this.abortFor(req, res);
      if (endpoint === '$events/result') {
        const args = record(request.payload.args, 'args');
        const claims = this.signer.open(String(args.eventId));
        if (claims.kind !== 'event' || claims.publicClientId !== args.clientId)
          throw new ClusterError(
            'invalid-event',
            'approval correlation does not match this client',
            409,
          );
        const node = (await this.cluster.nodes()).find(
          (node) => node.id === claims.nodeId && node.instanceId === claims.instanceId,
        );
        if (!node)
          throw new ClusterError(
            'event-owner-unavailable',
            'approval execution process is unavailable',
            409,
          );
        request.payload.args = { ...args, clientId: claims.clientId, eventId: claims.eventId };
        this.json(res, await this.rpcNode(node, request, undefined, signal));
        return;
      }
      const sessionId = this.sessionOf(request.method, request.payload);
      if (sessionId) {
        const { owner, node } = await this.cluster.route(sessionId);
        res.setHeader('x-dsh-cluster-node', owner.nodeId);
        res.setHeader('x-dsh-cluster-generation', String(owner.generation));
        this.json(res, await this.rpcNode(node, request, owner, signal));
        return;
      }
      if (endpoint === 'session/list' || endpoint === 'session/search') {
        const nodes = await this.cluster.nodes();
        const results = await Promise.all(
          nodes.map((node) => this.rpcNode(node, request, undefined, signal)),
        );
        this.json(res, await this.mergeCatalog(results, request));
        return;
      }
      this.json(res, await this.localRpc(request, undefined, signal));
      return;
    }
    // Raw routes and static assets remain streams; a Session query parameter routes binary uploads.
    const sessionId = url.searchParams.get('sessionId');
    if (sessionId) {
      const { owner, node } = await this.cluster.route(sessionId);
      // A signed raw-byte relay keeps uploads streaming and pins the receiving Session.
      await this.raw(req, res, node, owner);
      return;
    }
    // Attachment paths are store-wide in DSH: deployments must supply shared attachment storage.
    await this.proxyNative(req, res);
  }

  private abortFor(req: IncomingMessage, res: ServerResponse): AbortSignal {
    const controller = new AbortController();
    const abort = (): void => {
      controller.abort();
    };
    req.once('aborted', abort);
    res.once('close', () => {
      if (!res.writableFinished) abort();
    });
    return controller.signal;
  }

  sessionOf(endpoint: string, payload: unknown): string | undefined {
    return sessionOf(payload, this.native.descriptor?.(endpoint));
  }

  parseOwner(value: unknown): SessionOwnership {
    const owner = record(value, 'ownership');
    if (
      !validId(owner.sessionId) ||
      !validId(owner.nodeId) ||
      !validId(owner.instanceId) ||
      !validId(owner.token) ||
      typeof owner.generation !== 'number' ||
      !Number.isSafeInteger(owner.generation) ||
      owner.generation < 1 ||
      typeof owner.leaseUntil !== 'number' ||
      !['reserved', 'active', 'draining', 'released'].includes(String(owner.phase))
    )
      throw new ClusterError('bad-ownership', 'invalid ownership fields', 400);
    return {
      sessionId: owner.sessionId,
      nodeId: owner.nodeId,
      instanceId: owner.instanceId,
      token: owner.token,
      generation: owner.generation,
      leaseUntil: owner.leaseUntil,
      phase: owner.phase as SessionOwnership['phase'],
    };
  }

  private async localRpc(
    request: RpcRequest,
    owner: SessionOwnership | undefined,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    let release: (() => void) | undefined;
    if (owner) {
      if (this.sessionOf(request.method, request.payload) !== owner.sessionId)
        throw new ClusterError('session-mismatch', 'relay ownership differs from request', 409);
      const options: SessionOpenOptions = {};
      if (request.method === 'session/create') {
        const input = record(record(request.payload.args, 'args').request, 'request');
        options.create = {
          cwd: String(input.cwd),
          ...(typeof input.agentPreset === 'string' ? { agentPreset: input.agentPreset } : {}),
        };
      }
      release = await this.cluster.admit(owner, options);
    } else if (this.sessionOf(request.method, request.payload))
      throw new ClusterError('missing-owner', 'session RPC requires signed ownership', 409);
    try {
      const response = await fetch(`${this.native.origin()}/api/${request.method}`, {
        method: 'POST',
        headers: {
          cookie: await this.native.cookie(),
          'content-type': 'application/json',
          origin: this.native.origin(),
        },
        body: JSON.stringify(request),
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.config.requestTimeoutMs)]),
      });
      const value: unknown = await response.json();
      if (!response.ok)
        throw new ClusterError('backend-error', `DSH returned HTTP ${response.status}`, 502);
      return record(value, 'DSH response');
    } finally {
      release?.();
    }
  }

  private async rpcNode(
    node: ClusterNode,
    request: RpcRequest,
    owner: SessionOwnership | undefined,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    const body = JSON.stringify({ request, ...(owner ? { owner } : {}) });
    const response = await fetch(`${node.url}${INTERNAL}/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-dsh-cluster': this.auth('rpc', body, node),
      },
      body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.config.requestTimeoutMs)]),
    });
    const value: unknown = await response.json();
    if (!response.ok) {
      const error = object(value) && object(value.error) ? value.error : {};
      throw new ClusterError(
        typeof error.code === 'string' ? error.code : 'relay-error',
        typeof error.message === 'string' ? error.message : `relay HTTP ${response.status}`,
        response.status,
      );
    }
    return record(value, 'relay response');
  }

  private async mergeCatalog(results: JsonObject[], request: RpcRequest): Promise<JsonObject> {
    const rows = new Map<string, unknown>();
    let hasMore = false;
    for (const response of results) {
      const result = record(response.result, 'RPC result');
      if (result.ok !== true) return response;
      const value = record(result.value, 'catalog');
      hasMore ||= value.hasMore === true;
      if (!Array.isArray(value.items))
        throw new ClusterError('invalid-catalog', 'DSH catalog has no items array', 502);
      for (const item of value.items) {
        if (object(item) && validId(item.sessionId)) rows.set(item.sessionId, item);
      }
    }
    return {
      type: 'server-response',
      rpcId: request.rpcId,
      result: {
        ok: true,
        value: {
          items: [...rows.values()],
          ...(request.method === 'session/search' ? { hasMore } : {}),
        },
      },
    };
  }

  async upstream(node: ClusterNode | undefined): Promise<WebSocket> {
    if (node) {
      return new WebSocket(`${node.url.replace(/^http/, 'ws')}${INTERNAL}/mux`, {
        headers: { 'x-dsh-cluster': this.auth('mux', '', node) },
        maxPayload: this.config.maxSocketBytes,
        handshakeTimeout: this.config.requestTimeoutMs,
      });
    }
    return new WebSocket(`${this.native.origin().replace(/^http/, 'ws')}${MUX}`, {
      headers: { cookie: await this.native.cookie() },
      origin: this.native.origin(),
      maxPayload: this.config.maxSocketBytes,
      handshakeTimeout: this.config.requestTimeoutMs,
    });
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    this.cluster.assertHealthy();
    const path = new URL(req.url ?? '/', 'http://cluster').pathname;
    const internal = path === `${INTERNAL}/mux`;
    if (internal) this.verify(req, 'mux', '');
    else {
      this.origin(req);
      if (path !== MUX)
        throw new ClusterError('unknown-upgrade', 'only the DSH Remote mux is supported', 404);
    }
    this.sockets.handleUpgrade(req, socket, head, (websocket) => {
      const connection = new MuxConnection(websocket, this, internal);
      this.connections.add(connection);
      websocket.once('close', () => this.connections.delete(connection));
    });
  }

  private async raw(
    req: IncomingMessage,
    res: ServerResponse,
    node: ClusterNode,
    owner: SessionOwnership,
  ): Promise<void> {
    // Raw-byte relay is admitted by a separate signed query, without buffering file contents.
    const path = req.url ?? '/';
    req.headers['x-dsh-cluster-raw'] = this.signer.seal({
      kind: 'raw',
      owner,
      path,
      method: req.method,
      at: Date.now(),
    });
    req.url = `${INTERNAL}/raw${path}`;
    req.headers['x-dsh-cluster'] = this.auth('raw', '', node);
    await new Promise<void>((resolve, reject) => {
      res.once('finish', resolve);
      res.once('close', resolve);
      this.proxy.web(req, res, { target: node.url }, reject);
    });
  }

  private async proxyNative(req: IncomingMessage, res: ServerResponse): Promise<void> {
    req.headers.cookie = await this.native.cookie();
    req.headers.origin = this.native.origin();
    delete req.headers.authorization;
    delete req.headers['x-dsh-cluster'];
    delete req.headers['x-dsh-cluster-raw'];
    await new Promise<void>((resolve, reject) => {
      res.once('finish', resolve);
      res.once('close', resolve);
      this.proxy.web(req, res, { target: this.native.origin() }, reject);
    });
  }

  private json(res: ServerResponse, value: unknown): void {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(value));
  }

  private fail(res: ServerResponse, error: unknown): void {
    if (res.destroyed) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const code = error instanceof ClusterError ? error.code : 'transport-error';
    const message = error instanceof Error ? error.message : String(error);
    res.writeHead(error instanceof ClusterError ? error.status : 502, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify({ error: { code, message } }));
  }

  async close(): Promise<void> {
    clearInterval(this.topologyTimer);
    this.stopInvalidation();
    for (const connection of this.connections) connection.close();
    this.proxy.close();
    await new Promise<void>((resolve) => this.sockets.close(() => resolve()));
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
