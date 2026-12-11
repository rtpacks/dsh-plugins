import { describe, expect, it } from 'vitest';
import { resolveConfig, type Config } from '../src/config.ts';
import { parseRpc, prepareCreate, sessionOf, Signer } from '../src/routing.ts';

describe('DSH wire routing', () => {
  it('routes direct arguments, request objects and subagent addresses by Session', () => {
    expect(sessionOf({ args: { sessionId: 's1' } })).toBe('s1');
    expect(sessionOf({ args: { request: { sessionId: 's2' } } })).toBe('s2');
    expect(
      sessionOf({ args: { request: { address: { kind: 'session', sessionId: 's3' } } } }),
    ).toBe('s3');
    expect(
      sessionOf({
        args: {
          request: {
            address: { kind: 'subagent', parentSessionId: 'parent', childSessionId: 'child' },
          },
        },
      }),
    ).toBe('parent');
    expect(sessionOf({ args: {} })).toBeUndefined();
  });

  it('rejects ambiguous routing and malformed envelopes', () => {
    expect(() => sessionOf({ args: { sessionId: 'one', request: { sessionId: 'two' } } })).toThrow(
      'multiple',
    );
    expect(() => sessionOf({ args: { request: { sessionId: '' } } })).toThrow('invalid');
    expect(() =>
      parseRpc(
        { type: 'client-request', rpcId: 'r', method: 'session/cancel', payload: { args: {} } },
        'session/prompt',
      ),
    ).toThrow('does not match');
  });

  it('uses official descriptor lookup and context wires without guessing their names', () => {
    const lookup = {
      invocation: { kind: 'direct' },
      parameters: [{ source: 'lookup', lookup: 'agent', wire: 'target' }],
    };
    expect(sessionOf({ args: { target: 'owner-session', query: '' } }, lookup)).toBe(
      'owner-session',
    );
    expect(
      sessionOf(
        { args: { scopeId: 'owner-session' } },
        { invocation: { kind: 'context', context: 'agent', wire: 'scopeId' }, parameters: [] },
      ),
    ).toBe('owner-session');
    expect(() => sessionOf({ args: {} }, lookup)).toThrow('invalid');
    expect(() =>
      sessionOf({ args: { target: 'one', request: { sessionId: 'two' } } }, lookup),
    ).toThrow('multiple');
    expect(
      sessionOf(
        { args: { target: 'unrelated' } },
        {
          invocation: { kind: 'direct' },
          parameters: [{ source: 'lookup', lookup: 'workspace', wire: 'target' }],
        },
      ),
    ).toBeUndefined();
  });

  it('assigns new identities before routing create, keeping supplied identities stable', () => {
    const request = parseRpc(
      {
        type: 'client-request',
        rpcId: 'r',
        method: 'session/create',
        payload: { args: { request: {} } },
      },
      'session/create',
    );
    prepareCreate(request, '/workspaces');
    const first = sessionOf(request.payload);
    expect(first).toMatch(/^session-/);
    prepareCreate(request, '/workspaces');
    expect(sessionOf(request.payload)).toBe(first);
    expect(JSON.stringify(request)).toContain('/workspaces/');
  });

  it('keeps signed approval correlations portable between ingress nodes and rejects tampering', () => {
    const first = new Signer('a'.repeat(32));
    const second = new Signer('a'.repeat(32));
    const value = { nodeId: 'B', clientId: 'native', eventId: 'approval' };
    const token = first.seal(value);
    expect(second.open(token)).toEqual(value);
    expect(() => second.open(`${token}x`)).toThrow('signature');
    expect(() => new Signer('b'.repeat(32)).open(token)).toThrow('signature');
  });

  it('validates deployment config without pinning a user or a pnpm version', () => {
    const config = {
      provider: 'redis' as const,
      redis: { url: 'redis://localhost:6379' },
      nodeId: 'A',
      nodeUrl: 'http://node-a:9100',
      secret: 'a'.repeat(32),
    };
    expect(resolveConfig(config)).toMatchObject({
      sessionAffinity: 'migratable',
      heartbeatMs: 1000,
      heartbeatTtlMs: 10000,
      sessionAffinityMs: 180000,
    });
    expect(resolveConfig(config).listen).toEqual({ host: '127.0.0.1', port: 9100 });
    expect(resolveConfig({ ...config, listen: '0.0.0.0' }).listen).toEqual({
      host: '0.0.0.0',
      port: 9100,
    });
    expect(resolveConfig({ ...config, listen: '0.0.0.0:3081' }).listen).toEqual({
      host: '0.0.0.0',
      port: 3081,
    });
    expect(resolveConfig({ ...config, listen: '[::]:3082' }).listen).toEqual({
      host: '::',
      port: 3082,
    });
    expect(() => resolveConfig({ ...config, listen: 'http://0.0.0.0:3081' })).toThrow('listen');
    expect(() => resolveConfig({ ...config, listen: '0.0.0.0:99999' })).toThrow('listen port');
    expect(() =>
      resolveConfig({ ...config, sessionAffinity: 'invalid' as unknown as 'pinned' }),
    ).toThrow('sessionAffinity');
    expect(() => resolveConfig({ ...config, heartbeatMs: 15_000, heartbeatTtlMs: 30_000 })).toThrow(
      '3 * heartbeatMs',
    );
    expect(() => resolveConfig({ ...config, secret: 'short' })).toThrow('32 bytes');
  });

  it('selects PostgreSQL without requiring Redis configuration', () => {
    const input = {
      provider: 'pg' as const,
      pg: { url: 'postgresql://localhost/luwu' },
      nodeId: 'A',
      nodeUrl: 'http://node-a:9100',
      secret: 'a'.repeat(32),
    };
    expect(resolveConfig(input).provider).toBe('pg');
    expect(resolveConfig(input).redis).toBeUndefined();
    const missing: Config = { ...input };
    delete missing.pg;
    expect(() => resolveConfig(missing)).toThrow('pg.url');
  });
});
