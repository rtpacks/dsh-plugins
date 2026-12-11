import { randomUUID } from 'node:crypto';
import { Service, type Context } from '@deepseek-ai/cordis';
import { createClient } from 'redis';
import {
  ClusterError,
  ClusterProvider,
  type ClusterNode,
  type SessionOwnership,
} from '../provider.ts';

export interface RedisConfig {
  url: string;
  namespace?: string;
  connectTimeoutMs?: number;
}

// Redis TIME supplies every deadline; host clock differences do not affect ownership.
const CLOCK = `local t=redis.call('TIME'); local now=t[1]*1000+math.floor(t[2]/1000)\n`;
const MATCH = `local raw=redis.call('HGET',KEYS[2],ARGV[1]); if not raw then return '' end
local r=cjson.decode(raw); local expected=cjson.decode(ARGV[2]);
if r.token~=expected.token or r.generation~=expected.generation or r.nodeId~=expected.nodeId or r.instanceId~=expected.instanceId or r.leaseUntil<=now then return '' end
local nr=redis.call('HGET',KEYS[1],r.nodeId); if not nr then return '' end
local n=cjson.decode(nr); if n.instanceId~=r.instanceId or n.expiresAt<=now or redis.call('HEXISTS',KEYS[3],r.instanceId)==1 then return '' end
`;

/** Redis implementation; every key shares a hash tag for Redis Cluster Lua execution. */
export class RedisClusterProvider extends ClusterProvider {
  private readonly client;
  private readonly keys: string[];

  constructor(ctx: Context, config: RedisConfig) {
    super(ctx);
    if (!/^rediss?:\/\//.test(config.url))
      throw new Error('redis.url must be a redis:// or rediss:// URL');
    const namespace = config.namespace ?? 'dsh-cluster';
    if (!/^[\w.-]+$/.test(namespace))
      throw new Error('redis.namespace accepts letters, digits, _, . and -');
    this.keys = ['nodes', 'sessions', 'fenced', 'active'].map((key) => `{${namespace}}:${key}`);
    this.client = createClient({
      url: config.url,
      socket: { connectTimeout: config.connectTimeoutMs ?? 5000, reconnectStrategy: false },
      disableOfflineQueue: true,
    });
    this.client.on('error', (error: Error) => ctx.logger.warn(`cluster Redis: ${error.message}`));
  }

  async connect(): Promise<void> {
    await this.client.connect();
  }

  protected async [Service.init](): Promise<void> {
    this.ctx.effect(() => () => this.close(), 'cluster Redis connection');
    await this.connect();
  }

  private async eval(script: string, args: readonly string[]): Promise<string> {
    const result = await this.client.eval(CLOCK + script, {
      keys: this.keys,
      arguments: [...args],
    });
    if (typeof result !== 'string') throw new Error('unexpected Redis coordination response');
    if (result.startsWith('!'))
      throw new ClusterError(result.slice(1), `cluster coordination: ${result.slice(1)}`);
    return result;
  }

  async register(node: Omit<ClusterNode, 'expiresAt'>, ttlMs: number): Promise<ClusterNode> {
    return JSON.parse(
      await this.eval(
        `
local n=cjson.decode(ARGV[1]); local raw=redis.call('HGET',KEYS[1],n.id)
if redis.call('HEXISTS',KEYS[3],n.instanceId)==1 then return '!node-fenced' end
if raw then local old=cjson.decode(raw); if old.expiresAt>now and old.instanceId~=n.instanceId and redis.call('HEXISTS',KEYS[3],old.instanceId)==0 then return '!node-id-in-use' end
 if old.instanceId==n.instanceId and old.expiresAt<=now then return '!node-incarnation-expired' end end
n.expiresAt=now+tonumber(ARGV[2]); local out=cjson.encode(n); redis.call('HSET',KEYS[1],n.id,out); return out
`,
        [JSON.stringify(node), String(ttlMs)],
      ),
    ) as ClusterNode;
  }

  async heartbeat(
    node: Omit<ClusterNode, 'expiresAt'>,
    ttlMs: number,
  ): Promise<ClusterNode | undefined> {
    const value = await this.eval(
      `
local n=cjson.decode(ARGV[1]); local raw=redis.call('HGET',KEYS[1],n.id); if not raw then return '' end
local old=cjson.decode(raw); if old.instanceId~=n.instanceId or old.expiresAt<=now or redis.call('HEXISTS',KEYS[3],n.instanceId)==1 then return '' end
n.expiresAt=now+tonumber(ARGV[2]); local out=cjson.encode(n); redis.call('HSET',KEYS[1],n.id,out); return out
`,
      [JSON.stringify(node), String(ttlMs)],
    );
    return value ? (JSON.parse(value) as ClusterNode) : undefined;
  }

  async nodes(): Promise<ClusterNode[]> {
    return JSON.parse(
      await this.eval(
        `local out={}; for _,raw in ipairs(redis.call('HVALS',KEYS[1])) do local n=cjson.decode(raw); if n.expiresAt>now and redis.call('HEXISTS',KEYS[3],n.instanceId)==0 then table.insert(out,n) end end; if #out==0 then return '[]' end; return cjson.encode(out)`,
        [],
      ),
    ) as ClusterNode[];
  }

  async get(sessionId: string): Promise<SessionOwnership | undefined> {
    const value = await this.client.hGet(this.keys[1]!, sessionId);
    return value ? (JSON.parse(value) as SessionOwnership) : undefined;
  }

  async getNode(nodeId: string): Promise<ClusterNode | undefined> {
    const raw = await this.client.hGet(this.keys[0]!, nodeId);
    return raw ? (JSON.parse(raw) as ClusterNode) : undefined;
  }

  async retireExpired(owner: SessionOwnership): Promise<boolean> {
    return (
      (await this.eval(
        `
local raw=redis.call('HGET',KEYS[2],ARGV[1]); if not raw then return '' end
local r=cjson.decode(raw); local expected=cjson.decode(ARGV[2])
if r.token~=expected.token or r.generation~=expected.generation or r.nodeId~=expected.nodeId or r.instanceId~=expected.instanceId or r.phase=='released' then return '' end
if redis.call('HEXISTS',KEYS[3],r.instanceId)==1 then return 'ok' end
if r.leaseUntil>now then return '' end
local nr=redis.call('HGET',KEYS[1],r.nodeId)
if nr then local n=cjson.decode(nr); if n.instanceId==r.instanceId and n.expiresAt>now then return '' end end
redis.call('HSET',KEYS[3],r.instanceId,r.nodeId); return 'ok'
`,
        [owner.sessionId, JSON.stringify(owner)],
      )) === 'ok'
    );
  }

  async acquire(
    sessionId: string,
    candidates: readonly string[],
    leaseMs: number,
  ): Promise<SessionOwnership> {
    const value = await this.eval(
      `
local oldraw=redis.call('HGET',KEYS[2],ARGV[1]); local generation=0
if oldraw then
 local old=cjson.decode(oldraw); generation=old.generation
 if old.phase~='released' then
  local nr=redis.call('HGET',KEYS[1],old.nodeId); local alive=false
  if nr then local n=cjson.decode(nr); alive=n.instanceId==old.instanceId and n.expiresAt>now end
  if alive and old.leaseUntil>now and redis.call('HEXISTS',KEYS[3],old.instanceId)==0 then
   if old.phase=='draining' then return '!session-draining' end; return oldraw
  end
  if old.phase~='reserved' and redis.call('HEXISTS',KEYS[3],old.instanceId)==0 then return '!fencing-required' end
 end
end
redis.call('ZREMRANGEBYSCORE',KEYS[4],'-inf',now)
local counts={}; for _,id in ipairs(redis.call('ZRANGE',KEYS[4],0,-1)) do local raw=redis.call('HGET',KEYS[2],id); if raw then local r=cjson.decode(raw); if r.phase~='released' and r.leaseUntil>now then counts[r.instanceId]=(counts[r.instanceId] or 0)+1 end end end
local best=nil; local bestLoad=nil; local bestCount=nil
for _,id in ipairs(cjson.decode(ARGV[2])) do
 local raw=redis.call('HGET',KEYS[1],id)
 if raw then local n=cjson.decode(raw); local count=counts[n.instanceId] or 0
  if n.expiresAt>now and redis.call('HEXISTS',KEYS[3],n.instanceId)==0 and count<n.maxSessions then
   local load=n.activeRuns/n.maxRuns; local share=count/n.maxSessions
   if not best or load<bestLoad or (load==bestLoad and share<bestCount) then best=n; bestLoad=load; bestCount=share end
  end
 end
end
if not best then return '!no-node-capacity' end
local r={sessionId=ARGV[1],nodeId=best.id,instanceId=best.instanceId,generation=generation+1,token=ARGV[3],phase='reserved',leaseUntil=now+tonumber(ARGV[4])}
local out=cjson.encode(r); redis.call('HSET',KEYS[2],ARGV[1],out); redis.call('ZADD',KEYS[4],r.leaseUntil,ARGV[1]); return out
`,
      [sessionId, JSON.stringify(candidates), randomUUID(), String(leaseMs)],
    );
    return JSON.parse(value) as SessionOwnership;
  }

  async renew(owner: SessionOwnership, leaseMs: number): Promise<SessionOwnership | undefined> {
    const value = await this.eval(
      MATCH +
        `if r.phase=='released' then return '' end; if r.phase=='reserved' then r.phase='active' end; r.leaseUntil=now+tonumber(ARGV[3]); local out=cjson.encode(r); redis.call('HSET',KEYS[2],ARGV[1],out); redis.call('ZADD',KEYS[4],r.leaseUntil,ARGV[1]); return out`,
      [owner.sessionId, JSON.stringify(owner), String(leaseMs)],
    );
    return value ? (JSON.parse(value) as SessionOwnership) : undefined;
  }

  async drain(owner: SessionOwnership): Promise<SessionOwnership | undefined> {
    const value = await this.eval(
      MATCH +
        `if r.phase~='active' and r.phase~='reserved' then return '' end; r.phase='draining'; local out=cjson.encode(r); redis.call('HSET',KEYS[2],ARGV[1],out); return out`,
      [owner.sessionId, JSON.stringify(owner)],
    );
    return value ? (JSON.parse(value) as SessionOwnership) : undefined;
  }

  async release(owner: SessionOwnership): Promise<boolean> {
    return (
      (await this.eval(
        MATCH +
          `if r.phase~='draining' then return '' end; r.phase='released'; r.leaseUntil=0; redis.call('HSET',KEYS[2],ARGV[1],cjson.encode(r)); redis.call('ZREM',KEYS[4],ARGV[1]); return 'ok'`,
        [owner.sessionId, JSON.stringify(owner)],
      )) === 'ok'
    );
  }

  async fenceNode(nodeId: string, instanceId: string): Promise<void> {
    await this.eval(`redis.call('HSET',KEYS[3],ARGV[2],ARGV[1]); return 'ok'`, [
      nodeId,
      instanceId,
    ]);
  }

  async close(): Promise<void> {
    if (this.client.isOpen) this.client.destroy();
  }
}
