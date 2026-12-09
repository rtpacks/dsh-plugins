import type { ClientTransportHooks } from '@deepseek-ai/dsh-client-connection/client';

import { CLIENT_PATH } from './config.ts';
export { CLIENT_PATH } from './config.ts';

/** Runs before the official Connection captures its transport. No runtime imports. */
export function installTransport(prefix: string): void {
  const globals = globalThis as typeof globalThis & { __DSH_TRANSPORT__?: ClientTransportHooks };
  if (globals.__DSH_TRANSPORT__)
    throw new Error('dsh-cluster-client: another transport is already installed');
  const base = new URL('.', document.baseURI);
  const relay = new URL(prefix.slice(1) + '/', base);
  const localFetch = globalThis.fetch.bind(globalThis);
  const map = (input: string | URL): URL => {
    const url = new URL(input, base);
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname + 'api/'))
      throw new Error('dsh-cluster-client: only the official API channel is forwarded');
    return new URL(url.pathname.slice(base.pathname.length) + url.search, relay);
  };
  globals.__DSH_TRANSPORT__ = {
    fetch: (input, init) => localFetch(map(input), init),
    createWebSocket: (input) => {
      const url = new URL(input);
      url.protocol = base.protocol;
      const target = map(url);
      target.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
      return new WebSocket(target);
    },
  };
}

export function bootstrapScript(): string {
  return `(${installTransport.toString()})(${JSON.stringify(CLIENT_PATH)})`;
}
