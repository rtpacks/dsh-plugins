# dsh-cluster-client

[中文](README.md) | English

Connect a local DSH Web page to a remote DSH cluster. Configure one or more worker addresses; the client discovers other entries and routes messages, subscriptions, and approvals through the cluster.

- With only the client enabled locally, sessions execute on cluster workers.
- Enabling the server locally and registering it in the same cluster makes the local machine eligible for execution too.
- Switch entries when one becomes unavailable, allowing DSH to reconnect its subscriptions.
- Return an error when every entry is unavailable, without switching to local execution.

## Development

Requires Node.js ^24.22.3 or ≥26.13.1, pnpm ≥ 10 and < 11, and DSH 0.3.0-rc.1. Run from the repository root:

```sh
pnpm install
pnpm --filter dsh-cluster-client build
pnpm --filter dsh-cluster-client typecheck
pnpm --filter dsh-cluster-client test
```

## Installation and startup

```sh
pnpm --filter dsh-cluster-client pack --out /tmp/dsh-cluster-client.tgz
dsh plugin --profile web add /tmp/dsh-cluster-client.tgz
```

Enable it in the profile's `cordis.patch.yml`:

```yaml
- id: dsh-cluster-client
  disabled: false
  config:
    members:
      - http://node-a:3081
      - http://node-b:3081
      - http://node-c:3081
```

```sh
dsh web --host 127.0.0.1 --port 3080 --no-open
```

Open the local DSH page. The client needs no Redis / PostgreSQL connection or cluster secret. See the [configuration reference (Chinese)](CONFIG.md) for parameters and scope.
