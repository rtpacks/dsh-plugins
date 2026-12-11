import { randomUUID } from 'node:crypto';
import { WebSocket, type RawData } from 'ws';
import {
  parseRemoteStreamClientMessage,
  parseRemoteStreamServerMessage,
  type RemoteStreamClientMessage,
  type RemoteStreamServerMessage,
} from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import { ClusterError, type ClusterNode } from './provider.ts';
import { object, type JsonObject } from './routing.ts';
import type { ClusterTransport } from './transport.ts';

interface Hop {
  socket: WebSocket;
  node: ClusterNode | undefined;
  ready: JsonObject | undefined;
}

interface LogicalStream {
  id: string;
  endpoint: string;
  sessionId: string | undefined;
  clientId: string;
  hops: Hop[];
  pending: RemoteStreamClientMessage[];
  downlink: RemoteStreamServerMessage[];
  pendingBytes: number;
  opened: boolean;
  ready: boolean;
  closed: boolean;
}

/** A browser's streams can independently target different Session owners. */
export class MuxConnection {
  private readonly streams = new Map<string, LogicalStream>();
  private readonly heartbeat: NodeJS.Timeout;
  private alive = true;
  private closed = false;

  constructor(
    private readonly socket: WebSocket,
    private readonly transport: ClusterTransport,
    private readonly internal: boolean,
  ) {
    socket.on('message', (data, binary) => {
      if (binary) {
        socket.close(1003, 'text frames required');
        return;
      }
      try {
        this.receive(parseRemoteStreamClientMessage(rawText(data)));
      } catch {
        socket.close(1008, 'invalid DSH mux frame');
      }
    });
    socket.on('pong', () => {
      this.alive = true;
    });
    socket.on('error', () => this.close());
    socket.on('close', () => this.close());
    this.heartbeat = setInterval(() => {
      if (!this.alive) {
        this.close();
        return;
      }
      this.alive = false;
      if (socket.readyState === WebSocket.OPEN) socket.ping();
    }, transport.config.heartbeatMs * 2);
    this.heartbeat.unref();
  }

  private receive(frame: RemoteStreamClientMessage): void {
    if (this.closed) return;
    this.alive = true;
    this.transport.cluster.assertHealthy();
    if (frame.type === 'open') {
      if (this.streams.has(frame.streamId)) throw new Error('duplicate streamId');
      if (this.streams.size >= this.transport.config.maxStreams)
        throw new Error('too many logical streams');
      const stream: LogicalStream = {
        id: frame.streamId,
        endpoint: frame.endpoint,
        sessionId: this.transport.sessionOf(frame.endpoint, frame.payload),
        clientId: randomUUID(),
        hops: [],
        pending: [],
        downlink: [],
        pendingBytes: 0,
        opened: false,
        ready: false,
        closed: false,
      };
      this.streams.set(frame.streamId, stream);
      void this.open(stream, frame).catch((error: unknown) => this.fail(stream, error));
      return;
    }
    const stream = this.streams.get(frame.streamId);
    if (!stream) return;
    if (frame.type === 'cancel') {
      this.stop(stream);
      return;
    }
    if (!stream.opened) {
      stream.pendingBytes += Buffer.byteLength(JSON.stringify(frame));
      if (stream.pendingBytes > this.transport.config.maxSocketBytes) {
        this.fail(stream, new Error('uplink backlog exceeded'));
        return;
      }
      stream.pending.push(frame);
      return;
    }
    for (const hop of stream.hops) this.send(hop.socket, frame);
  }

  private async open(
    stream: LogicalStream,
    frame: Extract<RemoteStreamClientMessage, { type: 'open' }>,
  ): Promise<void> {
    let nodes: (ClusterNode | undefined)[];
    if (this.internal) {
      if (stream.sessionId) {
        const owner = await this.transport.cluster.getOwnership(stream.sessionId);
        if (!owner)
          throw new ClusterError('missing-owner', 'logical stream has no Session owner', 409);
        const release = await this.transport.cluster.admit(owner);
        release();
      }
      nodes = [undefined];
    } else if (stream.sessionId) {
      nodes = [(await this.transport.cluster.route(stream.sessionId)).node];
    } else if (frame.endpoint === '$events' || frame.endpoint === 'session/control') {
      nodes = await this.transport.cluster.nodes();
      if (!nodes.length) throw new ClusterError('no-nodes', 'no healthy DSH nodes');
    } else {
      nodes = [undefined];
    }
    await Promise.all(
      nodes.map(async (node) => {
        if (stream.closed) return;
        const socket = await this.transport.upstream(node);
        if (stream.closed) {
          socket.on('error', () => {});
          socket.terminate();
          return;
        }
        const hop: Hop = { socket, node, ready: undefined };
        stream.hops.push(hop);
        socket.on('message', (data, binary) => {
          if (stream.closed) return;
          try {
            if (binary) throw new Error('binary upstream frame');
            this.down(stream, hop, parseRemoteStreamServerMessage(rawText(data)), nodes.length);
          } catch (error) {
            this.fail(stream, error);
          }
        });
        socket.on('error', () => this.reconnect());
        socket.on('close', () => {
          if (!stream.closed) this.reconnect();
        });
        await new Promise<void>((resolve, reject) => {
          socket.once('error', reject);
          socket.once('close', () => reject(new Error('upstream closed before open')));
          socket.once('open', () => {
            this.send(socket, frame);
            resolve();
          });
        });
      }),
    );
    if (stream.closed) return;
    stream.opened = true;
    for (const pending of stream.pending)
      for (const hop of stream.hops) this.send(hop.socket, pending);
    stream.pending = [];
    stream.pendingBytes = 0;
  }

  private down(
    stream: LogicalStream,
    hop: Hop,
    frame: RemoteStreamServerMessage,
    count: number,
  ): void {
    if (frame.streamId !== stream.id) throw new Error('upstream streamId mismatch');
    const aggregate =
      !this.internal && (stream.endpoint === '$events' || stream.endpoint === 'session/control');
    if (!aggregate) {
      this.send(this.socket, frame);
      if (frame.type === 'end' || frame.type === 'error') this.stop(stream);
      return;
    }
    if (frame.type === 'error') {
      this.send(this.socket, frame);
      this.stop(stream);
      return;
    }
    if (frame.type === 'end') {
      this.reconnect();
      return;
    }
    const value = frame.value;
    if (!object(value)) throw new Error('invalid DSH event frame');
    const openingType = stream.endpoint === '$events' ? 'ready' : 'baseline';
    if (value.type === openingType) {
      if (hop.ready) throw new Error('duplicate stream baseline');
      hop.ready = value;
      if (stream.hops.length === count && stream.hops.every((peer) => peer.ready)) {
        stream.ready = true;
        if (stream.endpoint === '$events') {
          this.send(this.socket, {
            type: 'item',
            streamId: stream.id,
            value: { ...value, clientId: stream.clientId },
          });
        } else {
          const projections = Object.assign(
            Object.create(null) as JsonObject,
            ...stream.hops.map((peer) => {
              const opening = peer.ready!;
              if (!object(opening.value) || !object(opening.value.projections))
                throw new Error('invalid control baseline');
              return opening.value.projections;
            }),
          ) as JsonObject;
          this.send(this.socket, {
            type: 'item',
            streamId: stream.id,
            value: { type: 'baseline', value: { projections } },
          });
        }
        for (const buffered of stream.downlink) this.send(this.socket, buffered);
        stream.downlink = [];
      }
      return;
    }
    let output = frame;
    if (stream.endpoint === '$events' && (value.type === 'waterfall' || value.type === 'cancel')) {
      if (
        !hop.ready ||
        !hop.node ||
        typeof hop.ready.clientId !== 'string' ||
        typeof value.eventId !== 'string'
      )
        throw new Error('event arrived before node ready');
      const eventId = this.transport.signer.seal({
        kind: 'event',
        nodeId: hop.node.id,
        instanceId: hop.node.instanceId,
        publicClientId: stream.clientId,
        clientId: hop.ready.clientId,
        eventId: value.eventId,
      });
      output = { ...frame, value: { ...value, eventId } };
    }
    if (!stream.ready) {
      stream.pendingBytes += Buffer.byteLength(JSON.stringify(output));
      if (stream.pendingBytes > this.transport.config.maxSocketBytes)
        throw new Error('baseline backlog exceeded');
      stream.downlink.push(output);
    } else this.send(this.socket, output);
  }

  private send(socket: WebSocket, frame: unknown): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    const text = JSON.stringify(frame);
    if (socket.bufferedAmount + Buffer.byteLength(text) > this.transport.config.maxSocketBytes) {
      socket.close(1013, 'slow subscriber; reconnect to resync');
      return;
    }
    socket.send(text, (error) => {
      if (error) socket.terminate();
    });
  }

  private fail(stream: LogicalStream, error: unknown): void {
    if (stream.closed) return;
    // Carrier/placement failures must reach official Connection recovery as socket
    // loss. A wire business error only ends this stream and can strand its UI.
    if (
      !(error instanceof ClusterError) ||
      error.status >= 500 ||
      ['stale-owner', 'session-draining', 'missing-owner'].includes(error.code)
    ) {
      this.reconnect();
      return;
    }
    this.send(this.socket, {
      type: 'error',
      streamId: stream.id,
      error: {
        code: 'gateway/context-unavailable',
        message: error instanceof Error ? error.message : String(error),
        details: { clusterCode: error instanceof ClusterError ? error.code : 'stream-unavailable' },
      },
    });
    this.stop(stream);
  }

  private reconnect(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    for (const stream of this.streams.values()) this.stop(stream);
    this.socket.close(1012, 'cluster stream unavailable; reconnect');
  }

  private stop(stream: LogicalStream): void {
    if (stream.closed) return;
    stream.closed = true;
    this.streams.delete(stream.id);
    for (const hop of stream.hops) {
      this.send(hop.socket, { type: 'cancel', streamId: stream.id });
      if (hop.socket.readyState === WebSocket.OPEN) hop.socket.close();
      else hop.socket.terminate();
    }
    stream.pending = [];
    stream.downlink = [];
  }

  invalidate(sessionId?: string): void {
    if (!sessionId) {
      this.socket.close(1012, 'cluster topology changed; reconnect');
      return;
    }
    // A page reconnects all its streams, including approval correlation, as one generation.
    if ([...this.streams.values()].some((stream) => stream.sessionId === sessionId))
      this.socket.close(1012, 'Session owner changed; reconnect');
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    for (const stream of this.streams.values()) this.stop(stream);
    this.socket.terminate();
  }
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}
