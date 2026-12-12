import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createClient } from 'redis';
import pg from 'pg';
import { Context } from '@deepseek-ai/cordis';
import { WebSocket } from 'ws';
import { PGClusterProvider } from '../lib/index.js';
import type { SessionOwnership } from '../src/provider.ts';
import type {
  SessionCreateValue,
  SessionListValue,
  SessionWaitValue,
  SessionEventsPage,
} from '@deepseek-ai/dsh-api-session-controller';
import type { MockLlmServer } from '@deepseek-ai/dsh-llm-mock-server';
import type { LifecycleInput, SessionArchive } from './lifecycle-probe.ts';

type JsonObject = Record<string, unknown>;
interface LabNode {
  id: string;
  port: number;
  nativePort: number;
}
interface ProbeValue {
  type: string;
  clientId?: string;
  eventId?: string;
  agentId?: string;
  assistantStream?: { activeAttempt?: { stream: { texts?: readonly string[] }[] } };
}
interface ProbeFrame {
  streamId: string;
  value?: ProbeValue;
}
interface RpcValues {
  'session/create': SessionCreateValue;
  'session/list': SessionListValue;
  'session/events': SessionEventsPage;
  'session/wait': SessionWaitValue;
  'session/state': unknown;
  'session/prompt': unknown;
  'session/cancel': unknown;
  '$events/result': unknown;
}
interface RpcReply<T> {
  result?: { ok: boolean; value: T };
}
function object(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const { fetch, AbortSignal } = globalThis;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = process.env.DSH_CLUSTER_DSH_BIN;
if (!cli)
  throw new Error(
    'Set DSH_CLUSTER_DSH_BIN to an installed DSH 0.3.0-rc.1 lib/bin.js; see README.md',
  );
const nativeRequire = createRequire(resolve(cli));
const { startMockLlmServer } = (await import(
  pathToFileURL(nativeRequire.resolve('@deepseek-ai/dsh-llm-mock-server')).href
)) as typeof import('@deepseek-ai/dsh-llm-mock-server');
const directory = await mkdtemp(join(tmpdir(), 'dsh-cluster-real-'));
const namespace = `real-${randomUUID()}`;
const secret = randomBytes(32).toString('hex');
const driver = process.env.DSH_CLUSTER_PROVIDER ?? 'redis';
if (!['redis', 'pg'].includes(driver)) throw new Error('DSH_CLUSTER_PROVIDER must be redis or pg');
const pgUrl = process.env.DSH_CLUSTER_PG_URL;
if (driver === 'pg' && !pgUrl)
  throw new Error('DSH_CLUSTER_PG_URL is required for the real DSH PostgreSQL test');
const children: ChildProcess[] = [];
const sockets: WebSocket[] = [];
const checks: string[] = [];
let redisChild: ChildProcess | undefined;
let redisUrl = process.env.DSH_CLUSTER_REDIS_URL;
let redis: ReturnType<typeof createClient> | undefined;
let pgCoordinator: PGClusterProvider | undefined;
let mock: MockLlmServer | undefined;

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const number = address.port;
  await new Promise((resolve) => server.close(resolve));
  return number;
}
async function until<T>(
  read: () => T | Promise<T>,
  label: string,
  timeout = 15_000,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    await delay(25);
  }
  throw new Error(`Timed out: ${label}. Logs: ${directory}`);
}
function pass(text: string): void {
  checks.push(text);
  console.log(`PASS ${text}`);
}
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const timeout = globalThis.setTimeout(() => child.kill('SIGKILL'), 5000);
  timeout.unref();
  try {
    await exited;
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

try {
  if (driver === 'redis' && !redisUrl) {
    const number = await freePort();
    redisUrl = `redis://127.0.0.1:${number}`;
    redisChild = spawn(
      process.env.DSH_CLUSTER_REDIS_SERVER ?? 'redis-server',
      [
        '--bind',
        '127.0.0.1',
        '--port',
        String(number),
        '--save',
        '',
        '--appendonly',
        'no',
        '--dir',
        directory,
      ],
      { stdio: 'ignore' },
    );
    redisChild.on('error', (error) => console.error(error.message));
  }
  if (driver === 'redis')
    await until(async () => {
      assert(redisUrl);
      const client = createClient({ url: redisUrl, socket: { reconnectStrategy: false } });
      client.on('error', () => {});
      try {
        await client.connect();
        redis = client;
        return true;
      } catch {
        if (client.isOpen) client.destroy();
        return false;
      }
    }, 'Redis startup');
  else {
    assert(pgUrl);
    pgCoordinator = new PGClusterProvider(new Context(), { url: pgUrl, namespace });
    await pgCoordinator.connect();
  }
  mock = await startMockLlmServer({
    sequence: ['slow_success'],
    repeatLast: true,
    successText:
      'Native DSH executes the same Session while independent pages watch it through different cluster entrances.',
    chunkSize: 2,
    chunkDelayMs: 80,
  });
  const nodes: LabNode[] = [];
  for (const id of ['A', 'B', 'C'])
    nodes.push({ id, port: await freePort(), nativePort: await freePort() });
  const origins = nodes.map((node) => `http://127.0.0.1:${node.port}`);
  const clientPlugin = pathToFileURL(resolve(root, '../dsh-cluster-client/lib/index.js')).href;
  const clientProbe = pathToFileURL(
    resolve(root, '../dsh-cluster-client/scripts/client-probe.ts'),
  ).href;
  const clientPrefix = '/__dsh_cluster_client';
  for (const [index, node] of nodes.entries()) {
    const home = join(directory, node.id);
    await mkdir(home);
    // The lifecycle probe explicitly transfers official logs; this exercises restore without a shared filesystem.
    const config = {
      provider: node.id === 'B' ? 'external' : driver,
      nodeId: node.id,
      nodeUrl: origins[index],
      secret,
      ...(driver === 'pg'
        ? { pg: { url: pgUrl, namespace } }
        : { redis: { url: redisUrl, namespace } }),
      allowedOrigins: origins,
      heartbeatMs: 1000,
      heartbeatTtlMs: 10_000,
      sessionAffinity: 'migratable',
      sessionAffinityMs: 3_600_000,
      workspaceRoot: join(home, 'workspaces'),
    };
    const patch = join(home, 'cluster.patch.yml');
    const providerPatch =
      node.id === 'B'
        ? `    - id: cluster-provider-probe\n      name: ${JSON.stringify(pathToFileURL(join(root, 'scripts/provider-probe.ts')).href)}\n      config: ${JSON.stringify({ provider: driver, config: { url: driver === 'pg' ? pgUrl : redisUrl, namespace } })}\n`
        : '';
    const clientPatch =
      node.id === 'B'
        ? `    - id: dsh-cluster-client\n      name: ${JSON.stringify(clientPlugin)}\n      config: ${JSON.stringify({ members: [origins[0]], heartbeatMs: 1000 })}\n    - id: client-probe\n      name: ${JSON.stringify(clientProbe)}\n`
        : '';
    await writeFile(
      patch,
      `- id: session-title-llm\n  disabled: true\n- insert:\n${providerPatch}    - id: dsh-cluster-mesh\n      name: ${JSON.stringify(pathToFileURL(join(root, 'lib/index.js')).href)}\n      config: ${JSON.stringify(config)}\n${clientPatch}    - id: cluster-approval-probe\n      name: ${JSON.stringify(pathToFileURL(join(root, 'scripts/approval-probe.ts')).href)}\n    - id: cluster-lifecycle-probe\n      name: ${JSON.stringify(pathToFileURL(join(root, 'scripts/lifecycle-probe.ts')).href)}\n`,
    );
    const child = spawn(
      process.execPath,
      [
        resolve(cli),
        'web',
        '--patch',
        patch,
        '--host',
        '127.0.0.1',
        '--port',
        String(node.nativePort),
        '--no-open',
      ],
      {
        cwd: dirname(dirname(resolve(cli))),
        env: {
          ...process.env,
          DSH_HOME: home,
          DSH_TELEMETRY: '0',
          DEEPSEEK_API_KEY: 'cluster-test-only',
          DEEPSEEK_BASE_URL: `${mock.baseURL}/v1`,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    children.push(child);
    for (const source of [child.stdout, child.stderr])
      source.on('data', (chunk) => {
        void appendFile(join(directory, `${node.id}.log`), chunk);
      });
  }
  await until(
    async () => {
      if (children.some((child) => child.exitCode !== null || child.signalCode !== null))
        throw new Error(`DSH exited; inspect ${directory}`);
      const ready = await Promise.all(
        origins.map((origin) =>
          fetch(`${origin}/cluster/health`, { signal: AbortSignal.timeout(500) }).then(
            (response) => response.ok,
            () => false,
          ),
        ),
      );
      return ready.every(Boolean);
    },
    'three real DSH nodes',
    90_000,
  );
  await delay(1500); // Let each ingress observe the complete initial topology before opening pages.

  async function rpc<M extends keyof RpcValues>(
    index: number,
    method: M,
    request: JsonObject = {},
    rawArgs?: JsonObject,
  ): Promise<{ value: RpcValues[M]; node: string | null }> {
    const response = await fetch(`${origins[index]}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method,
        payload: {
          args: rawArgs ?? (method === 'session/list' ? { _request: request } : { request }),
        },
      }),
    });
    const body = (await response.json()) as RpcReply<RpcValues[M]>;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.result?.ok, true, JSON.stringify(body));
    assert(body.result);
    return { value: body.result.value, node: response.headers.get('x-dsh-cluster-node') };
  }
  const created: { value: SessionCreateValue; node: string | null }[] = [];
  for (let i = 0; i < 3; i++) created.push(await rpc((i + 1) % 3, 'session/create'));
  assert.equal(new Set(created.map((item) => item.node)).size, 3);
  pass('three Sessions are distributed across three real DSH processes');
  const sessionId = created[0]!.value.sessionId;
  for (let i = 0; i < 3; i++)
    assert.equal((await rpc(i, 'session/state', { sessionId })).node, created[0]!.node);
  assert.equal((await rpc(2, 'session/list')).value.items.length, 3);
  pass('all entrances route the same Session consistently and return a merged catalog');

  // A fourth DSH is a local client only: no mesh config and no worker registration.
  const clientHome = join(directory, 'client-only');
  await mkdir(clientHome);
  const clientPort = await freePort();
  const clientOrigin = `http://127.0.0.1:${clientPort}`;
  const clientPatchFile = join(clientHome, 'client.patch.yml');
  await writeFile(
    clientPatchFile,
    `- insert:\n    - id: dsh-cluster-client\n      name: ${JSON.stringify(clientPlugin)}\n      config: ${JSON.stringify({ members: [origins[0]], heartbeatMs: 1000 })}\n    - id: client-probe\n      name: ${JSON.stringify(clientProbe)}\n`,
  );
  const localChild = spawn(
    process.execPath,
    [
      resolve(cli),
      'web',
      '--patch',
      clientPatchFile,
      '--host',
      '127.0.0.1',
      '--port',
      String(clientPort),
      '--no-open',
    ],
    {
      cwd: dirname(dirname(resolve(cli))),
      env: { ...process.env, DSH_HOME: clientHome, DSH_TELEMETRY: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  children.push(localChild);
  for (const source of [localChild.stdout, localChild.stderr])
    source.on('data', (chunk) => {
      void appendFile(join(directory, 'client-only.log'), chunk);
    });
  await until(
    async () => {
      if (localChild.exitCode !== null)
        throw new Error(`local client exited; inspect ${directory}`);
      return fetch(`${clientOrigin}/__cluster_test/client`).then(
        (response) => response.ok,
        () => false,
      );
    },
    'local DSH client',
    90_000,
  );
  async function clientCookie(origin: string): Promise<string> {
    const info = (await (await fetch(`${origin}/__cluster_test/client`)).json()) as {
      authenticatedUrl: string;
    };
    const response = await fetch(info.authenticatedUrl, { redirect: 'manual' });
    assert.equal(response.status, 303);
    return response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(';')[0])
      .join('; ');
  }
  const localCookie = await clientCookie(clientOrigin);
  const html = await (await fetch(clientOrigin, { headers: { cookie: localCookie } })).text();
  assert(html.includes('__DSH_TRANSPORT__'));
  assert(html.includes(clientPrefix));
  async function clientRpc(origin: string, cookie: string, method: string, request: JsonObject) {
    const response = await fetch(`${origin}${clientPrefix}/api/${method}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method,
        payload: { args: { request } },
      }),
    });
    const result = (await response.json()) as RpcReply<SessionCreateValue>;
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.result?.ok, true, JSON.stringify(result));
    return { node: response.headers.get('x-dsh-cluster-node'), value: result.result!.value };
  }
  const localSessions = [];
  for (let i = 0; i < 3; i++)
    localSessions.push(await clientRpc(clientOrigin, localCookie, 'session/create', {}));
  assert.deepEqual(new Set(localSessions.map((session) => session.node)), new Set(['A', 'B', 'C']));
  const diagnostics = (await (await fetch(`${clientOrigin}/__cluster_test/client`)).json()) as {
    calls: number;
  };
  assert.equal(diagnostics.calls, 0);
  const members = (await (await fetch(`${origins[0]}/cluster/members`)).json()) as {
    members: { nodeId: string }[];
  };
  assert.equal(members.members.length, 3);
  pass(
    'a client-only DSH injects the official carrier and creates Sessions on remote workers without local execution',
  );
  const bothOrigin = `http://127.0.0.1:${nodes[1]!.nativePort}`;
  const bothCookie = await clientCookie(bothOrigin);
  const bothSessions = [];
  for (let i = 0; i < 3; i++)
    bothSessions.push(await clientRpc(bothOrigin, bothCookie, 'session/create', {}));
  assert(bothSessions.some((session) => session.node === 'B'));
  pass('one DSH can run client and server together and is eligible for cluster execution');
  const localSocket = new WebSocket(
    `${clientOrigin.replace('http:', 'ws:')}${clientPrefix}/api/remote.mux`,
    { headers: { cookie: localCookie }, origin: clientOrigin },
  );
  sockets.push(localSocket);
  const localFrames: ProbeFrame[] = [];
  localSocket.on('message', (data) => localFrames.push(JSON.parse(data.toString()) as ProbeFrame));
  await once(localSocket, 'open');
  localSocket.send(
    JSON.stringify({
      type: 'open',
      streamId: 'local-follow',
      endpoint: 'session/follow',
      payload: {
        args: { request: { address: { kind: 'session', sessionId }, assistantStream: true } },
      },
    }),
  );
  await until(
    () => localFrames.find((frame) => frame.value?.type === 'snapshot'),
    'local client receives official remote follow snapshot',
  );
  pass('local client relays native WebSocket subscriptions to a remote Session');

  async function page(index: number, sessions: readonly string[]) {
    const ws = new WebSocket(`${origins[index]!.replace('http:', 'ws:')}/api/remote.mux`, {
      origin: origins[index]!,
    });
    sockets.push(ws);
    const frames: ProbeFrame[] = [];
    ws.on('message', (data) => frames.push(JSON.parse(data.toString()) as ProbeFrame));
    await once(ws, 'open');
    ws.send(
      JSON.stringify({
        type: 'open',
        streamId: 'events',
        endpoint: '$events',
        payload: { args: {} },
      }),
    );
    const ready = await until(
      () => frames.find((frame) => frame.value?.type === 'ready'),
      'cluster event stream',
    );
    for (const id of sessions)
      ws.send(
        JSON.stringify({
          type: 'open',
          streamId: id,
          endpoint: 'session/follow',
          payload: {
            args: {
              request: { address: { kind: 'session', sessionId: id }, assistantStream: true },
            },
          },
        }),
      );
    for (const id of sessions)
      await until(
        () => frames.find((frame) => frame.streamId === id && frame.value?.type === 'snapshot'),
        'native Session snapshot',
      );
    assert(ready.value?.clientId);
    return { ws, frames, clientId: ready.value.clientId };
  }
  const first = await page(1, [sessionId, created[1]!.value.sessionId]);
  const second = await page(2, [sessionId]);
  pass(
    'one native mux watches Sessions on different nodes; two pages independently watch one Session',
  );
  const prompt = {
    sessionId,
    requestId: randomUUID(),
    mode: 'queue',
    content: [{ type: 'text', text: 'Exercise native DSH cluster routing.' }],
  };
  await clientRpc(clientOrigin, localCookie, 'session/prompt', prompt);
  const approval = await until(
    () =>
      first.frames.find(
        (frame) => frame.value?.type === 'waterfall' && frame.value.agentId === sessionId,
      )?.value,
    'native approval',
  );
  const otherApproval = await until(
    () =>
      second.frames.find(
        (frame) => frame.value?.type === 'waterfall' && frame.value.agentId === sessionId,
      )?.value,
    'approval on second page',
  );
  await rpc(
    0,
    '$events/result',
    {},
    {
      clientId: first.clientId,
      eventId: approval.eventId,
      outcome: { kind: 'result', value: 'allowed-once' },
    },
  );
  await until(
    () =>
      second.frames.find(
        (frame) => frame.value?.type === 'cancel' && frame.value.eventId === otherApproval.eventId,
      ),
    'settled approval removed on other page',
  );
  await until(() => mock!.requests.length > 0, 'mock model request');
  pass('native approval answered at a different entrance reaches its execution node');
  await delay(300);
  const late = await page(0, [sessionId]);
  const snapshot = late.frames.find(
    (frame) => frame.streamId === sessionId && frame.value?.type === 'snapshot',
  );
  assert(
    snapshot?.value?.assistantStream,
    'late page receives the current assistant stream snapshot',
  );
  const generated =
    snapshot.value.assistantStream.activeAttempt?.stream
      .flatMap((frame) => frame.texts ?? [])
      .join('') ?? '';
  assert(generated.startsWith('Native'), JSON.stringify(snapshot.value.assistantStream));
  pass('a page opened during generation receives the native in-progress assistant snapshot');
  const before = second.frames.length;
  first.ws.close();
  await once(first.ws, 'close');
  await until(() => second.frames.length > before, 'remaining page receives generation');
  await rpc(1, 'session/prompt', prompt);
  await rpc(2, 'session/cancel', { sessionId });
  await until(
    async () =>
      (await rpc(0, 'session/wait', { sessionId, timeoutMs: 100 })).value.reason === 'idle',
    'cancel reaches idle',
  );
  pass('closing one page leaves execution and other subscribers running; cross-entry cancel works');
  const history = (
    await rpc(1, 'session/events', { address: { kind: 'session', sessionId }, maxMessages: 100 })
  ).value;
  const submitted = history.records.filter(
    (item) =>
      item.event.type === 'user/message' &&
      object(item.event.data) &&
      object(item.event.data.source) &&
      item.event.data.source.rpcId === prompt.requestId,
  );
  assert.equal(submitted.length, 1);
  pass('retrying the same native prompt requestId creates one durable user message');
  await page(1, [sessionId]);
  pass('reconnection at another entrance restores the same native Session');

  async function lifecycle(
    index: number,
    input: Extract<LifecycleInput, { action: 'export' }>,
  ): Promise<SessionArchive>;
  async function lifecycle(
    index: number,
    input: Extract<LifecycleInput, { action: 'restore' }>,
  ): Promise<SessionOwnership>;
  async function lifecycle(
    index: number,
    input: Extract<LifecycleInput, { action: 'fence' }>,
  ): Promise<unknown>;
  async function lifecycle(index: number, input: LifecycleInput): Promise<unknown> {
    const response = await fetch(
      `http://127.0.0.1:${nodes[index]!.nativePort}/__cluster_test/lifecycle`,
      { method: 'POST', body: JSON.stringify(input) },
    );
    const value = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
  }
  const source = nodes.findIndex((node) => node.id === created[0]!.node);
  const destination = (source + 1) % 3;
  const log = await lifecycle(source, { action: 'export', sessionId, release: true });
  const released = pgCoordinator
    ? await pgCoordinator.get(sessionId)
    : (JSON.parse((await redis!.hGet(`{${namespace}}:sessions`, sessionId))!) as SessionOwnership);
  assert.equal(released?.phase, 'released');
  const moved = await lifecycle(destination, { action: 'restore', log });
  assert.equal(moved.nodeId, nodes[destination]!.id);
  assert.equal(moved.generation, 2);
  const afterMove = await rpc(source, 'session/state', { sessionId });
  assert.equal(afterMove.node, nodes[destination]!.id);
  pass(
    'official AgentHandle releases its writer; a different node restores the original Session ID from transferred official logs',
  );
  const movedPage = await page(source, [sessionId]);
  await rpc(source, 'session/prompt', {
    sessionId,
    requestId: randomUUID(),
    mode: 'queue',
    content: [{ type: 'text', text: 'Continue after cross-node restore.' }],
  });
  const movedApproval = await until(
    () =>
      movedPage.frames.find(
        (frame) => frame.value?.type === 'waterfall' && frame.value.agentId === sessionId,
      )?.value,
    'approval after restore',
  );
  await rpc(
    source,
    '$events/result',
    {},
    {
      clientId: movedPage.clientId,
      eventId: movedApproval.eventId,
      outcome: { kind: 'result', value: 'allowed-once' },
    },
  );
  await until(() => mock!.requests.length >= 2, 'model after restore');
  assert(JSON.stringify(mock.requests.at(-1)).includes('Exercise native DSH cluster routing.'));
  await rpc(source, 'session/cancel', { sessionId });
  await until(
    async () =>
      (await rpc(source, 'session/wait', { sessionId, timeoutMs: 100 })).value.reason === 'idle',
    'restored Session idle',
  );
  pass('the restored DSH model request includes the prior user prompt and accepts new input');

  const durable = await lifecycle(destination, { action: 'export', sessionId });
  const ownerHealth = (await (await fetch(`${origins[destination]}/cluster/health`)).json()) as {
    nodeId: string;
    instanceId: string;
  };
  const exited = once(children[destination]!, 'exit');
  children[destination]!.kill('SIGKILL');
  await exited;
  const recovery = (destination + 1) % 3;
  await lifecycle(recovery, {
    action: 'fence',
    nodeId: ownerHealth.nodeId,
    instanceId: ownerHealth.instanceId,
  });
  const recovered = await lifecycle(recovery, { action: 'restore', log: durable });
  assert.equal(recovered.generation, 3);
  assert.equal((await rpc(source, 'session/state', { sessionId })).node, nodes[recovery]!.id);
  const recoveredHistory = (
    await rpc(source, 'session/events', {
      address: { kind: 'session', sessionId },
      maxMessages: 100,
    })
  ).value;
  assert(JSON.stringify(recoveredHistory).includes('Continue after cross-node restore.'));
  pass(
    'after SIGKILL and explicit confirmed fencing, another process restores the same Session with a new generation',
  );
  await writeFile(
    join(directory, 'result.json'),
    JSON.stringify(
      {
        dsh: nativeRequire('@deepseek-ai/dsh/package.json').version,
        provider: driver,
        topology: `three processes on one host, independent local DSH homes, real ${driver === 'pg' ? 'PostgreSQL' : 'Redis'}, official mock model`,
        sessionId,
        checks,
      },
      null,
      2,
    ),
  );
  console.log(`Evidence: ${directory}/result.json`);
} finally {
  for (const socket of sockets) socket.terminate();
  await Promise.all(children.map(stop));
  if (mock) await mock.close();
  if (redis?.isOpen) {
    await redis.del([
      `{${namespace}}:nodes`,
      `{${namespace}}:sessions`,
      `{${namespace}}:fenced`,
      `{${namespace}}:active`,
    ]);
    redis.destroy();
  }
  if (redisChild) await stop(redisChild);
  if (pgCoordinator) {
    await pgCoordinator.close();
    const pool = new pg.Pool({ connectionString: pgUrl });
    try {
      for (const table of ['dsh_cluster_sessions', 'dsh_cluster_nodes', 'dsh_cluster_fenced'])
        await pool.query(`DELETE FROM ${table} WHERE namespace=$1`, [namespace]);
    } finally {
      await pool.end();
    }
  }
}
