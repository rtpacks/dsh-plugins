import { Context } from '@deepseek-ai/cordis';
import {
  installConnection,
  type ConnectionHandle,
} from '@deepseek-ai/dsh-client-connection/client';
import { apply as installGateway } from '@deepseek-ai/dsh-api-gateway/client';

/** Official Web Connection/Gateway stack without a rendered page or event answerers. */
export function connectionProbe(origin: string) {
  const ctx = new Context();
  installConnection(ctx, {
    interactions: 'answer',
    transport: {
      streamBaseUrl: origin + '/',
      createWebSocket: (url) => new globalThis.WebSocket(url),
    },
    recovery: { backoffBaseMs: 100, backoffMaxMs: 500 },
  });
  installGateway(ctx);
  const connection = ctx.get('connection') as unknown as ConnectionHandle;
  return {
    state: () => connection.state.getSnapshot(),
    generation: () => connection.generation.getSnapshot()?.id,
    close: () => ctx.fiber.dispose(),
  };
}
