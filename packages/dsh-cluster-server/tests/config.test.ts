import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { resolveWorkerConfig, writePatch, type WorkerConfig } from '../src/config.ts';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
function config(): WorkerConfig {
  return {
    home: '.dsh',
    nativePort: 3080,
    cluster: {
      provider: 'redis',
      redis: { url: 'redis://localhost:6379' },
      nodeId: 'A',
      advertiseUrl: 'http://localhost:3081',
      secret: 'x'.repeat(32),
    },
  };
}
test('a Redis deployment does not require PostgreSQL or a bundled session backend', () => {
  const result = resolveWorkerConfig(config());
  expect(result.cluster.provider).toBe('redis');
  expect(result.cluster.pg).toBeUndefined();
  expect(result.sessionBackend).toBeUndefined();
  expect(result.cluster.redis?.namespace).toBeUndefined();
});
test('keeps independently chosen session backend packages and patches', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-server-config-'));
  directories.push(home);
  const input = config();
  input.home = home;
  input.sessionBackend = {
    packages: ['example-storage'],
    patches: [{ insert: [{ id: 'custom-storage', name: 'example-storage' }] }],
  };
  const path = await writePatch(resolveWorkerConfig(input));
  const patch: unknown[] = JSON.parse(await readFile(path, 'utf8'));
  expect(patch[0]).toEqual(input.sessionBackend.patches[0]);
  expect(JSON.stringify(patch)).not.toContain('session-rdb');
  expect(JSON.stringify(patch)).not.toContain('connectionString');
  expect(patch[1]).toMatchObject({ id: 'dsh-cluster-coordinator', disabled: false });
});
