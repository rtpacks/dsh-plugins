import assert from 'node:assert/strict';
import { test } from 'vitest';
import { supervise } from '../src/supervisor.ts';

test('confirms the captured instance only after its actual process exits', async () => {
  let confirmed = false;
  let pid = 0;
  await assert.rejects(
    supervise({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      spawnOptions: { stdio: 'ignore' },
      identify: async () => ({ nodeId: 'A', instanceId: 'original-instance' }),
      onReady: (child) => {
        pid = child.pid!;
        child.kill('SIGKILL');
      },
      confirm: async (identity) => {
        assert.deepEqual(identity, {
          nodeId: 'A',
          instanceId: 'original-instance',
        });
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
        confirmed = true;
      },
    }),
    /confirmed exit recorded/,
  );
  assert.equal(confirmed, true);
});

test('startup failures with no captured identity never fence a different instance', async () => {
  let confirmed = false;
  await assert.rejects(
    supervise({
      command: process.execPath,
      args: ['-e', 'process.exit(1)'],
      spawnOptions: { stdio: 'ignore' },
      identify: async () => undefined,
      confirm: async () => {
        confirmed = true;
      },
    }),
    /Worker stopped/,
  );
  assert.equal(confirmed, false);
});

test('stopping the supervisor first stops the worker, then confirms its exit', async () => {
  const controller = new AbortController();
  let pid = 0;
  let confirmed = false;
  await supervise({
    command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    spawnOptions: { stdio: 'ignore' },
    signal: controller.signal,
    identify: async () => ({ nodeId: 'A', instanceId: 'one' }),
    onReady: (child) => {
      pid = child.pid!;
      controller.abort();
    },
    confirm: async () => {
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      confirmed = true;
    },
  });
  assert.equal(confirmed, true);
});

test('a failed fencing write remains a failure after the worker has stopped', async () => {
  await assert.rejects(
    supervise({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      spawnOptions: { stdio: 'ignore' },
      identify: async () => ({ nodeId: 'A', instanceId: 'one' }),
      onReady: (child) => {
        child.kill('SIGKILL');
      },
      confirm: async () => {
        throw new Error('coordination unavailable');
      },
    }),
    /coordination unavailable/,
  );
});
