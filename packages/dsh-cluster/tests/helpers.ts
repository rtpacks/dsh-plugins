import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createClient } from 'redis';
import pg from 'pg';

const binary = process.env.DSH_CLUSTER_REDIS_SERVER ?? 'redis-server';
export const redisAvailable =
  !!process.env.DSH_CLUSTER_REDIS_URL || spawnSync(binary, ['--version']).status === 0;

const pgBinary = (name: string): string =>
  process.env.DSH_CLUSTER_PG_BIN ? join(process.env.DSH_CLUSTER_PG_BIN, name) : name;
export const pgAvailable =
  !!process.env.DSH_CLUSTER_PG_URL || spawnSync(pgBinary('initdb'), ['--version']).status === 0;

export async function port(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test listener');
  const number = address.port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return number;
}

export async function until<T>(
  read: () => T | Promise<T>,
  timeout = 5000,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    await delay(15);
  }
  throw new Error('test condition timed out');
}

export async function startRedis(): Promise<{ url: string; stop(): Promise<void> }> {
  const external = process.env.DSH_CLUSTER_REDIS_URL;
  if (external) return { url: external, stop: async () => {} };
  const directory = await mkdtemp(join(tmpdir(), 'dsh-cluster-redis-'));
  const number = await port();
  const child = spawn(
    binary,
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
  const url = `redis://127.0.0.1:${number}`;
  await until(async () => {
    const client = createClient({ url, socket: { reconnectStrategy: false } });
    client.on('error', () => {});
    try {
      await client.connect();
      return true;
    } catch {
      return false;
    } finally {
      if (client.isOpen) client.destroy();
    }
  });
  return {
    url,
    stop: async () => {
      await stopChild(child);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  timer.unref();
  try {
    await exited;
  } finally {
    clearTimeout(timer);
  }
}

/** Launch an isolated PostgreSQL cluster as the current non-root test user. */
export async function startPostgres(): Promise<{ url: string; stop(): Promise<void> }> {
  const external = process.env.DSH_CLUSTER_PG_URL;
  if (external) return { url: external, stop: async () => {} };
  const directory = await mkdtemp(join(tmpdir(), 'dsh-pg-'));
  const data = join(directory, 'data');
  const init = spawnSync(
    pgBinary('initdb'),
    ['-D', data, '-U', 'dsh_cluster_test', '--auth=trust', '--no-locale', '-E', 'UTF8'],
    { encoding: 'utf8' },
  );
  if (init.status !== 0) {
    await rm(directory, { recursive: true, force: true });
    throw new Error(`test initdb failed: ${init.stderr || init.error?.message}`);
  }
  const number = await port();
  const child = spawn(
    pgBinary('postgres'),
    ['-D', data, '-h', '127.0.0.1', '-p', String(number), '-k', directory],
    { stdio: 'ignore' },
  );
  const stop = async (): Promise<void> => {
    await stopChild(child);
    await rm(directory, { recursive: true, force: true });
  };
  const url = `postgresql://dsh_cluster_test@127.0.0.1:${number}/postgres`;
  try {
    await until(async () => {
      const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 200 });
      try {
        await client.connect();
        return true;
      } catch {
        return false;
      } finally {
        await client.end();
      }
    });
    return { url, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
