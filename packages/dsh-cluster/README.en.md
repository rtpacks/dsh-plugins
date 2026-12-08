# dsh-cluster

[中文](README.md) | English

Run DSH across multiple nodes, with each session assigned to one execution node. No changes to DSH source code are required.

- Send messages, check status, stop execution, and respond to approvals through any node.
- Watch the same conversation from multiple pages, including existing content and live updates, with reconnection support.
- Assign new sessions to nodes with lower load, with configurable limits on concurrent runs and assigned sessions.
- Set how long an idle session stays on its current node. With shared session storage configured, idle sessions can resume on another node.
- Use Redis or PostgreSQL to track nodes and session assignments.

## Development

Requires Node.js ≥ 24.9.0, pnpm ≥ 10 and < 11, and DSH 0.2.2-rc.5. Run from the repository root:

```sh
pnpm install
pnpm --filter dsh-cluster build
pnpm --filter dsh-cluster typecheck
pnpm --filter dsh-cluster test
```

After changing the code, rebuild, package, reinstall the plugin, and restart DSH.

## Installation and startup

Package and install the plugin from the repository root:

```sh
pnpm --filter dsh-cluster pack --out /tmp/dsh-cluster.tgz
dsh plugin --profile web add /tmp/dsh-cluster.tgz
```

Copy the [environment variable example](examples/.env.example), fill in and export the required variables, then choose a configuration file:

- Redis: [cordis.patch.yml](examples/cordis.patch.yml)
- PostgreSQL: [cordis.pg.patch.yml](examples/cordis.pg.patch.yml)

Give each node a unique name and address. All nodes share the same database, cluster name, and secret. See the [configuration reference (Chinese)](CONFIG.md) for all parameters.

```sh
# Redis
dsh web --patch /path/to/cordis.patch.yml --host 127.0.0.1 --port 3080 --no-open

# PostgreSQL
dsh web --patch /path/to/cordis.pg.patch.yml --host 127.0.0.1 --port 3080 --no-open
```

Configure your existing Nginx to forward requests to port `9100` on each node. See the [Nginx configuration example](examples/nginx.conf), then open the page through Nginx.
