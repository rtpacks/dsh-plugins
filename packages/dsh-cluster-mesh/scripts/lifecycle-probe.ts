// Test-only loopback route for official-log export/restore and explicit operator fencing.
// This fixture is never included in a deployment example or the published package.
import type { Context } from '@deepseek-ai/cordis';
import {
  SessionId,
  SessionLogOffset,
  type SessionHeader,
  type SessionEvent,
} from '@deepseek-ai/dsh-session';
import type {} from '../src/cluster.ts';
import type {} from '@deepseek-ai/dsh-host-webserver';

export interface SessionArchive {
  header: SessionHeader;
  inheritedEventCount: number;
  events: readonly SessionEvent[];
}
export type LifecycleInput =
  | { action: 'export'; sessionId: string; release?: boolean }
  | { action: 'restore'; log: SessionArchive }
  | { action: 'fence'; nodeId: string; instanceId: string };

export const inject = ['cluster', 'clusterProvider', 'sessionPersistence', 'webServer', 'sessions'];
export function apply(ctx: Context): void {
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/__cluster_test/lifecycle',
        auth: 'anonymous',
        handler: (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405);
            res.end();
            return;
          }
          void (async () => {
            let text = '';
            for await (const chunk of req) text += chunk.toString();
            const input = JSON.parse(text) as LifecycleInput;
            let value: unknown;
            if (input.action === 'export') {
              const session = ctx.sessions.get(SessionId(input.sessionId));
              if (session) await ctx.sessions.flush(session);
              if (input.release) await ctx.cluster.release(input.sessionId);
              const handle = await ctx.sessionPersistence.open(SessionId(input.sessionId), 'read');
              try {
                value = {
                  header: handle.header,
                  inheritedEventCount: handle.inheritedEventCount,
                  events: (await handle.read()).events,
                };
              } finally {
                await handle.close();
              }
            } else if (input.action === 'restore') {
              const { header, events, inheritedEventCount } = input.log;
              const handle = await ctx.sessionPersistence.create(header, {
                inheritedEventCount: SessionLogOffset(inheritedEventCount),
              });
              try {
                await handle.append(events);
                await handle.flush();
              } finally {
                await handle.close();
              }
              value = await ctx.clusterProvider.acquire(
                header.id,
                [ctx.cluster.config.nodeId],
                ctx.cluster.config.heartbeatTtlMs,
              );
            } else if (input.action === 'fence') {
              await ctx.cluster.confirmFenced(input.nodeId, input.instanceId);
              value = {};
            } else throw new Error('unknown test action');
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(value));
          })().catch((error: unknown) => {
            res.writeHead(500);
            res.end(
              JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
            );
          });
        },
      }),
    'cluster lifecycle test route',
  );
}
