import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFile, cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import { createRequire } from 'node:module';
import { parse, stringify } from 'yaml';
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server';
import { PGClusterProvider, RedisClusterProvider } from 'dsh-cluster-mesh';
import type {
  SessionCreateValue,
  SessionWaitValue,
  SessionEventsPage,
} from '@deepseek-ai/dsh-api-session-controller';
import pg from 'pg';
import { WebSocket } from 'ws';
import { connectionProbe } from '../../dsh-cluster-mesh/scripts/connection-probe.ts';
const require = createRequire(import.meta.url);
const cli = resolve(dirname(require.resolve('@deepseek-ai/dsh/package.json')), 'lib/bin.js');

interface RpcValues {
  'session/create': SessionCreateValue;
  'session/wait': SessionWaitValue;
  'session/events': SessionEventsPage;
  'session/state': unknown;
  'session/prompt': unknown;
  '$events/result': unknown;
}
interface Frame {
  value?: { type: string; agentId?: string; clientId?: string; eventId?: string };
}
class RpcFailure extends Error {
  readonly code: string;
  constructor(code: string, status: number) {
    super(`RPC failed: ${status} ${code}`);
    this.code = code;
  }
}
const exec = promisify(execFile);
const root = resolve(dirname(new URL(import.meta.url).pathname), '..');
const directory = await mkdtemp(join(tmpdir(), 'dsh-cluster-recovery-'));
const container = `dsh-cluster-recovery-${randomUUID()}`;
const password = randomBytes(24).toString('hex');
const children: ChildProcess[] = [];
const sockets: WebSocket[] = [];
const checks: string[] = [];
const sessionAffinityMs = 1500;
const heartbeatTtlMs = 3000;
const coordination = process.argv[2] ?? 'pg';
if (coordination !== 'pg' && coordination !== 'redis')
  throw new Error('Recovery test expects pg or redis');
let provider: PGClusterProvider | RedisClusterProvider | undefined;
let pool: pg.Pool | undefined;
let sessionPool: pg.Pool | undefined;
let mock: Awaited<ReturnType<typeof startMockLlmServer>> | undefined;
let dockerStarted = false;
let redisStarted = false;
let webConnection: ReturnType<typeof connectionProbe> | undefined;

async function until<T>(
  read: () => Promise<T> | T,
  label: string,
  timeout = 30_000,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    await delay(50);
  }
  throw new Error(`Timed out: ${label}; logs: ${directory}`);
}
function pass(message: string): void {
  checks.push(message);
  console.log(`PASS ${message}`);
}
async function port(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGCONT');
  child.kill('SIGTERM');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 8000);
  try {
    await exited;
  } finally {
    clearTimeout(timeout);
  }
}
async function run(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const child = spawn(process.execPath, args, {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let output = '';
  child.stdout!.on('data', (part) => {
    output += String(part);
  });
  child.stderr!.on('data', (part) => {
    output += String(part);
  });
  const [code] = await once(child, 'exit');
  await writeFile(join(directory, 'setup.log'), output, { mode: 0o600 });
  assert.equal(code, 0, `Setup failed; inspect ${directory}/setup.log`);
}
try {
  await exec('docker', [
    'run',
    '--detach',
    '--rm',
    '--name',
    container,
    '--publish',
    '127.0.0.1::5432',
    '--tmpfs',
    '/var/lib/postgresql/data',
    '--env',
    'POSTGRES_USER=dsh_test',
    '--env',
    'POSTGRES_DB=dsh_test',
    '--env',
    `POSTGRES_PASSWORD=${password}`,
    process.env.DSH_TEST_PG_IMAGE ?? 'registry.intra.zhiqiansec.net/scmdb-base/postgres:14.5',
  ]);
  dockerStarted = true;
  const mapped = (await exec('docker', ['port', container, '5432/tcp'])).stdout
    .trim()
    .split(':')
    .at(-1);
  const url = `postgresql://dsh_test:${password}@127.0.0.1:${mapped}/dsh_test`;
  pool = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 500 });
  await until(
    () =>
      pool!.query('SELECT 1').then(
        () => true,
        () => false,
      ),
    'PostgreSQL startup',
  );
  // New session-rdb validates an empty database before claiming its identity.
  // Keep coordination tables out of that database; both still use public.
  await pool.query('CREATE DATABASE dsh_sessions');
  const sessionUrl = new URL(url);
  sessionUrl.pathname = '/dsh_sessions';
  sessionPool = new pg.Pool({ connectionString: sessionUrl.href, connectionTimeoutMillis: 500 });
  let redisUrl: string | undefined;
  if (coordination === 'redis') {
    await exec('docker', [
      'run',
      '--detach',
      '--rm',
      '--name',
      `${container}-redis`,
      '--publish',
      '127.0.0.1::6379',
      '--tmpfs',
      '/data',
      process.env.DSH_TEST_REDIS_IMAGE ?? 'registry.intra.zhiqiansec.net/scmdb-base/redis:8.6.4',
      'redis-server',
      '--save',
      '',
      '--appendonly',
      'no',
    ]);
    redisStarted = true;
    await until(
      () =>
        exec('docker', ['exec', `${container}-redis`, 'redis-cli', 'ping']).then(
          (result) => result.stdout.trim() === 'PONG',
          () => false,
        ),
      'Redis startup',
    );
    const mapped = (await exec('docker', ['port', `${container}-redis`, '6379/tcp'])).stdout
      .trim()
      .split(':')
      .at(-1);
    redisUrl = `redis://127.0.0.1:${mapped}`;
  }
  provider =
    coordination === 'pg'
      ? new PGClusterProvider(new Context(), { url })
      : new RedisClusterProvider(new Context(), { url: redisUrl! });
  await provider.connect();
  mock = await startMockLlmServer({
    sequence: ['slow_success'],
    repeatLast: true,
    successText: 'PostgreSQL keeps the original conversation across workers.',
    chunkSize: 2,
    chunkDelayMs: 100,
  });
  const env = {
    ...process.env,
    DSH_TELEMETRY: '0',
    DEEPSEEK_API_KEY: 'recovery-test-only',
    DEEPSEEK_BASE_URL: `${mock.baseURL}/v1`,
  };
  const nodes = [];
  for (const id of ['A', 'B']) {
    const nativePort = await port();
    const clusterPort = await port();
    const home = join(directory, id);
    const config = {
      home,
      nativePort,
      sessionBackend: {
        packages: ['@morlay/better-session@0.2.0'],
        patches: [
          { id: 'better-session', config: { type: 'postgres', connectionString: sessionUrl.href } },
        ],
      },
      cluster: {
        provider: coordination,
        ...(coordination === 'pg' ? { pg: { url } } : { redis: { url: redisUrl! } }),
        nodeId: id,
        nodeUrl: `http://127.0.0.1:${clusterPort}`,
        secret: 'test-only-' + password,
        sessionAffinity: 'migratable',
        sessionAffinityMs,
        heartbeatMs: 250,
        heartbeatTtlMs,
      },
    };
    const file = join(directory, `${id}.patch.yml`);
    await writeFile(
      file,
      stringify([
        ...config.sessionBackend.patches,
        { id: 'dsh-cluster-mesh', disabled: false, config: config.cluster },
      ]),
      {
        mode: 0o600,
      },
    );
    nodes.push({
      id,
      nativePort,
      clusterPort,
      home,
      file,
      origin: config.cluster.nodeUrl,
    });
  }
  const a = nodes[0]!;
  const b = nodes[1]!;
  // Use the same backend dependency versions as this checkout's reviewed lockfile.
  // A fresh profile must not silently select a newer Morlay dependency mid-test.
  const lock = parse(await readFile(resolve(root, '../../pnpm-lock.yaml'), 'utf8')) as {
    packages: Record<string, unknown>;
  };
  const overrides: Record<string, string> = {};
  for (const key of Object.keys(lock.packages)) {
    const match = /^(@morlay\/[^@]+)@([^()]+)$/.exec(key);
    if (!match) continue;
    const name = match[1]!;
    const version = match[2]!;
    assert(
      !overrides[name] || overrides[name] === version,
      `Conflicting locked versions of ${name}`,
    );
    overrides[name] = version;
  }
  await mkdir(join(a.home, 'profiles/web'), { recursive: true });
  await writeFile(
    join(a.home, 'profiles/web/pnpm-workspace.yaml'),
    stringify({
      packages: ['.'],
      nodeLinker: 'hoisted',
      autoInstallPeers: false,
      overrides,
    }),
  );
  await run(
    [cli, 'plugin', '--profile', 'web', 'add', `link:${root}`, '@morlay/better-session@0.2.0'],
    { ...env, DSH_HOME: a.home },
  );
  await mkdir(join(b.home, 'profiles'), { recursive: true });
  await cp(join(a.home, 'profiles/web'), join(b.home, 'profiles/web'), {
    recursive: true,
  });
  // Only test fixtures use approval hooks; deployment patch remains the same as pnpm start.
  const probe = resolve(root, '../dsh-cluster-mesh/scripts/approval-probe.ts');
  for (const node of nodes)
    await writeFile(
      join(node.home, 'profiles/web/cordis.patch.yml'),
      JSON.stringify([
        { id: 'session-title-llm', disabled: true },
        { insert: [{ id: 'recovery-approval', name: probe }] },
      ]),
    );
  function launch(node: typeof a): {
    child: ChildProcess;
    ready: Promise<number>;
  } {
    const child = spawn(
      process.execPath,
      [
        cli,
        '--profile',
        'web',
        '--patch',
        node.file,
        '--host',
        '127.0.0.1',
        '--port',
        String(node.nativePort),
        '--no-open',
      ],
      {
        cwd: root,
        env: { ...env, DSH_HOME: node.home },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    children.push(child);
    for (const stream of [child.stdout!, child.stderr!])
      stream.on('data', (chunk) => {
        void appendFile(join(directory, `${node.id}.log`), chunk).catch((error: unknown) =>
          console.error(error),
        );
      });
    const ready = until(
      async () => {
        if (child.exitCode !== null || child.signalCode !== null)
          throw new Error(`Worker ${node.id} exited before ready; ${directory}`);
        return fetch(`${node.origin}/cluster/health`, { signal: AbortSignal.timeout(500) }).then(
          (response) => (response.ok ? child.pid : undefined),
          () => undefined,
        );
      },
      `${node.id} startup`,
      90_000,
    );
    return { child, ready };
  }

  async function rpc<M extends keyof RpcValues>(
    node: typeof a,
    method: M,
    request: unknown,
    raw = false,
  ): Promise<{ value: RpcValues[M]; node: string | null }> {
    const response = await fetch(`${node.origin}/api/${method}`, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method,
        payload: { args: raw ? request : { request } },
      }),
    });
    const body = (await response.json()) as {
      result?: { ok: boolean; value: RpcValues[M] };
      error?: { code: string };
    };
    if (response.status !== 200 && body.error)
      throw new RpcFailure(body.error.code, response.status);
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.result?.ok, true, JSON.stringify(body));
    return {
      value: body.result!.value,
      node: response.headers.get('x-dsh-cluster-node'),
    };
  }
  async function watch(node: typeof a) {
    const socket = new WebSocket(`${node.origin.replace('http:', 'ws:')}/api/remote.mux`);
    sockets.push(socket);
    const frames: Frame[] = [];
    socket.on('message', (data) => frames.push(JSON.parse(data.toString())));
    socket.on('error', () => {});
    await once(socket, 'open');
    socket.send(
      JSON.stringify({
        type: 'open',
        streamId: 'events',
        endpoint: '$events',
        payload: { args: {} },
      }),
    );
    const ready = await until(
      () => frames.find((frame) => frame.value?.type === 'ready'),
      'event stream ready',
    );
    assert(ready.value?.clientId);
    return { frames, clientId: ready.value.clientId };
  }
  async function approve(
    node: typeof a,
    page: Awaited<ReturnType<typeof watch>>,
    sessionId: string,
  ) {
    const event = await until(
      () =>
        page.frames.find(
          (frame) => frame.value?.type === 'waterfall' && frame.value.agentId === sessionId,
        )?.value,
      'approval',
    );
    await rpc(
      node,
      '$events/result',
      {
        clientId: page.clientId,
        eventId: event.eventId,
        outcome: { kind: 'result', value: 'allowed-once' },
      },
      true,
    );
  }
  const firstA = launch(a);
  await firstA.ready;
  const firstB = launch(b);
  await firstB.ready;
  // These raw test sockets do not run Connection's reconnect loop. Let the two
  // topology-check ticks settle before creating the subscription for this phase.
  await delay(600);
  const session = await rpc(a, 'session/create', {});
  const sessionId = session.value.sessionId as string;
  assert.equal(session.node, 'A');
  const owner1 = (await provider.get(sessionId))!;
  const pageA = await watch(b);
  const marker = 'Remember PG recovery marker luwu-cedar.';
  await rpc(b, 'session/prompt', {
    sessionId,
    requestId: randomUUID(),
    mode: 'queue',
    content: [{ type: 'text', text: marker }],
  });
  await until(
    () => pageA.frames.some((frame) => frame.value?.type === 'waterfall'),
    'pending approval',
  );
  await delay(sessionAffinityMs * 2);
  assert.equal((await provider.get(sessionId))!.phase, 'active');
  assert.equal((await provider.get(sessionId))!.generation, owner1.generation);
  pass('a pending approval keeps its owner beyond sessionAffinityMs');
  await approve(b, pageA, sessionId);
  await until(() => mock!.requests.length >= 1, 'model started');
  await delay(sessionAffinityMs + 250);
  assert.equal((await provider.get(sessionId))!.phase, 'active');
  pass('active model generation keeps its owner beyond sessionAffinityMs');
  await until(
    async () =>
      (await rpc(b, 'session/wait', { sessionId, timeoutMs: 100 })).value.reason === 'idle',
    'first turn completes',
  );
  const history1 = (
    await rpc(b, 'session/events', {
      address: { kind: 'session', sessionId },
      maxMessages: 100,
    })
  ).value;
  const timer = Date.now();
  await until(async () => {
    if ((await provider!.get(sessionId))?.phase === 'released') return true;
    // A concurrent release may temporarily close admission while disposing its handle.
    try {
      await rpc(b, 'session/state', { sessionId }); // Passive reads must not reset the deadline.
    } catch (error) {
      if (
        !(error instanceof RpcFailure) ||
        !['session-draining', 'stale-owner'].includes(error.code)
      )
        throw error;
    }
    return (await provider!.get(sessionId))?.phase === 'released';
  }, 'automatic idle release');
  assert(Date.now() - timer < sessionAffinityMs * 3);
  pass('sessionAffinityMs releases the writer automatically while state reads continue');
  await stop(firstA.child); // Retire A only after the automatically released record was observed.
  await until(
    async () => !(await provider!.nodes()).some((node) => node.id === 'A'),
    'A heartbeat expires',
  );
  await delay(600); // Settle removal invalidation before the next raw test subscription.
  const restored = await rpc(b, 'session/state', { sessionId });
  assert.equal(restored.node, 'B');
  const owner2 = (await provider.get(sessionId))!;
  assert(owner2.generation > owner1.generation);
  const history2 = (
    await rpc(b, 'session/events', {
      address: { kind: 'session', sessionId },
      maxMessages: 100,
    })
  ).value;
  assert.deepEqual(history2.records.slice(0, history1.records.length), history1.records);
  assert(
    history2.records
      .slice(history1.records.length)
      .every((record) => record.event.type === 'session/end-seed'),
  );
  assert(history2.records.every((record, index) => record.event.seq === index));
  const sessions = await sessionPool.query('SELECT count(*)::integer AS count FROM t_sessions');
  assert.equal(sessions.rows[0].count, 1);
  pass(
    'B restores the same sessionId and preserved event history directly from public session-rdb tables',
  );
  const pageB = await watch(b);
  const continueB = await rpc(b, 'session/prompt', {
    sessionId,
    requestId: randomUUID(),
    mode: 'queue',
    content: [{ type: 'text', text: 'Continue on B.' }],
  });
  assert.equal(continueB.node, 'B');
  await approve(b, pageB, sessionId);
  await until(() => mock!.requests.length >= 2, 'B model request');
  assert(JSON.stringify(mock.requests.at(-1)).includes(marker));
  const secondA = launch(a);
  await secondA.ready;
  await until(
    async () =>
      (await rpc(b, 'session/wait', { sessionId, timeoutMs: 100 })).value.reason === 'idle',
    'B finishes',
  );
  pass('B continues a new turn with the original conversation in its model context');
  // Start another turn on the existing B owner, then crash during actual generation.
  await rpc(b, 'session/prompt', {
    sessionId,
    requestId: randomUUID(),
    mode: 'queue',
    content: [{ type: 'text', text: 'Crash during this turn.' }],
  });
  await until(() => mock!.requests.length >= 3, 'in-flight B generation');
  const crashingOwner = (await provider.get(sessionId))!;
  assert.equal(crashingOwner.nodeId, 'B');
  // Exercise the same official Connection/Gateway recovery used by Web. Keep
  // this observer outside approval phases: it intentionally has no UI answerers.
  webConnection = connectionProbe(a.origin);
  await until(() => webConnection!.state() === 'connected', 'official Web Connection ready');
  const connectionGeneration = webConnection.generation()!;
  const bExited = once(firstB.child, 'exit');
  process.kill(await firstB.ready, 'SIGKILL');
  await bExited;
  // No parent supervisor or manual fencing: wait only for the missing heartbeat.
  await until(
    async () => !(await provider!.nodes()).some((node) => node.id === 'B'),
    'B heartbeat expires',
  );
  await delay(600); // Settle topology invalidation before the next subscription.
  const recovered = await rpc(a, 'session/state', { sessionId });
  assert.equal(recovered.node, 'A');
  const owner3 = (await provider.get(sessionId))!;
  assert(owner3.generation > crashingOwner.generation);
  assert.notEqual(owner3.instanceId, owner1.instanceId);
  await until(
    () =>
      webConnection!.state() === 'connected' &&
      (webConnection!.generation() ?? 0) > connectionGeneration,
    'official Web Connection recovers after member expiry',
  );
  const recoveredGeneration = webConnection.generation();
  await delay(600);
  assert.equal(webConnection.state(), 'connected');
  assert.equal(webConnection.generation(), recoveredGeneration);
  await webConnection.close();
  webConnection = undefined;
  pass(
    'official Web Connection reconnects at the surviving ingress and remains connected after member loss',
  );
  pass(
    'after SIGKILL and heartbeat expiry, the surviving mesh node automatically acquires a new generation',
  );
  const pageRecovered = await watch(a);
  await rpc(a, 'session/prompt', {
    sessionId,
    requestId: randomUUID(),
    mode: 'queue',
    content: [{ type: 'text', text: 'Continue after the crash.' }],
  });
  await approve(a, pageRecovered, sessionId);
  await until(() => mock!.requests.length >= 4, 'recovered model request');
  assert(JSON.stringify(mock.requests.at(-1)).includes(marker));
  await until(
    async () =>
      (await rpc(a, 'session/wait', { sessionId, timeoutMs: 100 })).value.reason === 'idle',
    'recovered turn completes',
  );
  pass('after a crash during generation, the recovered Session accepts and completes a new turn');
  // Suspend the entire DSH process: HTTP and heartbeats stop together, with no
  // local helper left running to confirm its exit. Then resume the stale process.
  const secondB = launch(b);
  await secondB.ready;
  await until(
    async () => (await provider!.get(sessionId))?.phase === 'released',
    'A idle release before suspension',
  );
  await delay(600);
  const resumedOnA = await rpc(a, 'session/state', { sessionId });
  assert.equal(resumedOnA.node, 'A');
  const requestsBeforePause = mock.requests.length;
  await rpc(b, 'session/prompt', {
    sessionId,
    requestId: randomUUID(),
    mode: 'queue',
    content: [{ type: 'text', text: 'Suspend the worker during this turn.' }],
  });
  await until(() => mock!.requests.length > requestsBeforePause, 'A generation before suspension');
  const pausedOwner = (await provider.get(sessionId))!;
  secondA.child.kill('SIGSTOP');
  await until(
    async () =>
      !(await provider!.nodes()).some((node) => node.instanceId === pausedOwner.instanceId),
    'suspended A heartbeat expires',
  );
  const restoredOnB = await rpc(b, 'session/state', { sessionId });
  assert.equal(restoredOnB.node, 'B');
  const afterPause = (await provider.get(sessionId))!;
  assert(afterPause.generation > pausedOwner.generation);
  assert.equal(await provider.renew(pausedOwner, heartbeatTtlMs), undefined);
  pass('a fully suspended worker is replaced after heartbeat expiry');
  secondA.child.kill('SIGCONT');
  await delay(600);
  assert(!(await provider.nodes()).some((node) => node.instanceId === pausedOwner.instanceId));
  const oldHealth = await fetch(`${a.origin}/cluster/health`, {
    signal: AbortSignal.timeout(1000),
  }).catch(() => undefined);
  assert(!oldHealth?.ok);
  assert.equal((await provider.get(sessionId))!.generation, afterPause.generation);
  pass('a resumed stale worker cannot renew its old token, report healthy, or reclaim the session');
  const pauseRecoveredPage = await watch(b);
  await rpc(b, 'session/prompt', {
    sessionId,
    requestId: randomUUID(),
    mode: 'queue',
    content: [{ type: 'text', text: 'Continue after the worker suspension.' }],
  });
  await approve(b, pauseRecoveredPage, sessionId);
  await until(
    () => mock!.requests.length > requestsBeforePause + 1,
    'B generation after suspension',
  );
  assert(JSON.stringify(mock.requests.at(-1)).includes(marker));
  await until(
    async () =>
      (await rpc(b, 'session/wait', { sessionId, timeoutMs: 100 })).value.reason === 'idle',
    'B finishes after suspension',
  );
  pass(
    'the surviving worker completes a new turn with original history after a suspended peer resumes',
  );
  await writeFile(
    join(directory, 'result.json'),
    JSON.stringify(
      {
        dsh: require('@deepseek-ai/dsh/package.json').version,
        betterSession: createRequire(join(a.home, 'profiles/web/package.json'))(
          '@morlay/better-session/package.json',
        ).version,
        sessionRdb: createRequire(join(a.home, 'profiles/web/package.json'))(
          '@morlay/session-rdb/package.json',
        ).version,
        topology: `two directly launched DSH workers with YAML patches and no supervisor; ${coordination} coordination; PostgreSQL sessions; public schema; default dsh-cluster namespace`,
        sessionId,
        sessionAffinityMs,
        heartbeatMs: 250,
        heartbeatTtlMs,
        checks,
      },
      null,
      2,
    ),
  );
  console.log(`Evidence: ${directory}/result.json`);
} finally {
  await webConnection?.close();
  for (const socket of sockets) socket.terminate();
  await Promise.all(children.map(stop));
  await mock?.close();
  await provider?.close();
  await pool?.end();
  await sessionPool?.end();
  if (redisStarted) await exec('docker', ['rm', '--force', '--volumes', `${container}-redis`]);
  if (dockerStarted) await exec('docker', ['rm', '--force', '--volumes', container]);
}
