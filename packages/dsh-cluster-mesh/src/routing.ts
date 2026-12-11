import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { ClusterError } from './provider.ts';

export type JsonObject = Record<string, unknown>;

export function object(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function record(value: unknown, label: string): JsonObject {
  if (!object(value)) throw new ClusterError('bad-request', `${label} must be an object`, 400);
  return value;
}

export function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 1024 &&
    [...value].every((character) => character.charCodeAt(0) >= 32)
  );
}

/** Public Gateway descriptor facts that identify Session/Agent lookups. */
export interface SessionRouteDescriptor {
  invocation: { kind: string; context?: string; wire?: string };
  parameters: readonly { source: string; lookup?: string; wire: string }[];
}

/** DSH arguments identify a Session directly, through an address, or a declared lookup. */
export function sessionOf(
  payload: unknown,
  descriptor?: SessionRouteDescriptor,
): string | undefined {
  const args = record(record(payload, 'payload').args, 'payload.args');
  const values: unknown[] = [args, ...Object.values(args)];
  const ids = new Set<string>();
  const add = (id: unknown): void => {
    if (!validId(id)) throw new ClusterError('bad-request', 'invalid Session identity', 400);
    ids.add(id);
  };
  // Generated scoped calls use their descriptor's wire name rather than a
  // request.sessionId. Resolving these on an ingress would resume a second writer.
  const invocation = descriptor?.invocation;
  if (invocation?.kind === 'context' && ['agent', 'session'].includes(invocation.context ?? '')) {
    if (invocation.wire !== undefined) add(args[invocation.wire]);
  }
  for (const parameter of descriptor?.parameters ?? []) {
    if (parameter.source === 'lookup' && ['agent', 'session'].includes(parameter.lookup ?? ''))
      add(args[parameter.wire]);
  }
  for (const value of values) {
    if (!object(value)) continue;
    if (value.sessionId !== undefined) {
      if (!validId(value.sessionId))
        throw new ClusterError('bad-request', 'invalid sessionId', 400);
      ids.add(value.sessionId);
    }
    if (value.address !== undefined) {
      const address = record(value.address, 'address');
      const id = address.kind === 'subagent' ? address.parentSessionId : address.sessionId;
      if (!validId(id)) throw new ClusterError('bad-request', 'invalid Session address', 400);
      ids.add(id);
    }
  }
  if (ids.size > 1)
    throw new ClusterError(
      'ambiguous-session',
      'request names multiple Session routing owners',
      400,
    );
  return [...ids][0];
}

export interface RpcRequest extends JsonObject {
  type: 'client-request';
  rpcId: string;
  method: string;
  payload: JsonObject;
}

export function parseRpc(value: unknown, endpoint: string): RpcRequest {
  const request = record(value, 'RPC');
  if (
    request.type !== 'client-request' ||
    !validId(request.rpcId) ||
    request.method !== endpoint ||
    !object(request.payload)
  )
    throw new ClusterError('bad-request', 'RPC envelope does not match endpoint', 400);
  record(request.payload.args, 'payload.args');
  return request as RpcRequest;
}

export function prepareCreate(request: RpcRequest, workspaceRoot: string): void {
  if (request.method !== 'session/create') return;
  const args = record(request.payload.args, 'args');
  const input = args.request === undefined ? {} : record(args.request, 'request');
  if (input.workspaceId !== undefined)
    throw new ClusterError(
      'workspace-not-supported',
      'cluster create currently accepts cwd; workspaceId needs a shared workspace registry adapter',
      400,
    );
  const id = input.sessionId ?? `session-${randomUUID()}`;
  if (!validId(id)) throw new ClusterError('bad-request', 'invalid sessionId', 400);
  const cwd = input.cwd ?? resolve(workspaceRoot, Buffer.from(id).toString('base64url'));
  if (
    typeof cwd !== 'string' ||
    !cwd ||
    (input.agentPreset !== undefined && typeof input.agentPreset !== 'string')
  )
    throw new ClusterError('bad-request', 'invalid cwd or agentPreset', 400);
  args.request = { ...input, sessionId: id, cwd };
}

/** Opaque signed routing correlation, portable across ingress processes. */
export class Signer {
  constructor(private readonly secret: string) {}

  seal(value: JsonObject): string {
    const body = Buffer.from(JSON.stringify(value)).toString('base64url');
    return `${body}.${createHmac('sha256', this.secret).update(body).digest('base64url')}`;
  }

  open(token: string): JsonObject {
    const [body, mac, extra] = token.split('.');
    if (!body || !mac || extra || token.length > 16384)
      throw new ClusterError('bad-signature', 'invalid cluster signature', 403);
    const expected = createHmac('sha256', this.secret).update(body).digest();
    const supplied = Buffer.from(mac, 'base64url');
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied))
      throw new ClusterError('bad-signature', 'invalid cluster signature', 403);
    try {
      return record(
        JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as unknown,
        'signed context',
      );
    } catch {
      throw new ClusterError('bad-signature', 'invalid signed cluster context', 403);
    }
  }
}
