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
        auth: 'required',
        handler: async (req, res) => {
          await relay.http(req, res);
        },
      }),
    'cluster client HTTP',
  );
  ctx.effect(
    () =>
      ctx.webServer.registerUpgrade({
        path: `${CLIENT_PATH}/api/remote.mux`,
        auth: 'required',
        handler: async (req, socket, head, peer) => {
          if (!peer || peer.signal.aborted) {
            socket.destroy();
            return;
          }
          const abort = (): void => {
            socket.destroy();
          };
          peer.signal.addEventListener('abort', abort, { once: true });
          const release = (): void => {
            peer.signal.removeEventListener('abort', abort);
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
