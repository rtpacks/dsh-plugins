import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-host-webserver';
import type {} from '@deepseek-ai/dsh-client-connection';
import { CLIENT_PATH, bootstrapScript } from './bootstrap.ts';
import { resolveConfig, type Config } from './config.ts';
import { ClusterClient } from './relay.ts';

export { ClusterClient } from './relay.ts';
export { resolveConfig } from './config.ts';
export type { Config, ResolvedConfig } from './config.ts';
export const name = 'dsh-cluster-client';
export const inject = ['webServer', 'connection'];

/** Install the official Web transport hooks and a same-origin relay to the cluster. */
export function apply(ctx: Context, input: Config): void {
  const config = resolveConfig(input);
  const relay = new ClusterClient(config);
  ctx.effect(() => () => relay.close(), 'cluster client relay');
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: CLIENT_PATH,
        handler: async (req, res) => {
          const admission = ctx.connection.admit(req);
          if ('rejection' in admission) {
            res.writeHead(admission.rejection);
            res.end();
            return;
          }
          await relay.http(req, res);
        },
      }),
    'cluster client HTTP',
  );
  ctx.effect(
    () =>
      ctx.webServer.registerUpgrade({
        path: `${CLIENT_PATH}/api/remote.mux`,
        handler: async (req, socket, head) => {
          const admission = ctx.connection.admitConnection(req);
          if ('rejection' in admission) {
            socket.end(`HTTP/1.1 ${admission.rejection} Rejected\r\nConnection: close\r\n\r\n`);
            return;
          }
          const release = (): void => {
            void admission.release().catch((error: unknown) => ctx.logger.warn(error));
          };
          socket.once('close', release);
          socket.once('error', release);
          try {
            await relay.upgrade(req, socket, head);
          } catch (error) {
            release();
            socket.destroy();
            ctx.logger.warn(error);
          }
        },
      }),
    'cluster client WebSocket',
  );
  ctx.on('webserver/index-inject', (rows) => {
    rows.push({ kind: 'script', placement: 'head', text: bootstrapScript() });
  });
  relay.start();
}
