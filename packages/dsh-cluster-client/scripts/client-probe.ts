// Test-only loopback diagnostics; not included in the package's build or file list.
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-client-connection';
import type {} from '@deepseek-ai/dsh-host-webserver';
import type { WebEntryUrl } from '@deepseek-ai/dsh-host-webserver';

export const inject = ['connection', 'webServer'];
export function apply(ctx: Context): void {
  let calls = 0;
  ctx.on('connection/request', async (_req, _res, next) => {
    calls++;
    return next();
  });
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/__cluster_test/client',
        auth: 'anonymous',
        handler: (_req, res) => {
          const entries: WebEntryUrl[] = [];
          ctx.emit(ctx.webServer, 'webserver/entry-url', ctx.webServer.getOrigin(), entries);
          const entry = entries.find((entry) => entry.open);
          if (!entry) {
            res.writeHead(503);
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              calls,
              authenticatedUrl: entry.url,
            }),
          );
        },
      }),
    'client test diagnostics',
  );
}
