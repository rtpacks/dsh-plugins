# dsh-cluster-coordinator

[中文](README.md) | English

Run DSH across multiple nodes, with each session assigned to one execution node. No changes to DSH source code are required.

- Send messages, check status, stop execution, and respond to approvals through any node.
- Watch the same conversation from multiple pages, including existing content and live updates, with reconnection support.
- Assign new sessions to nodes with lower load, with configurable limits on concurrent runs and assigned sessions.
- Use Redis or PostgreSQL to track nodes and session assignments.

```mermaid
flowchart TD
    N[Nginx] --> A[DSH A]
    N --> B[DSH B]
    N --> C[DSH C]
    A --> R
    B --> R
    C --> R
    R["dsh-cluster / Distributed coordination"] --> DB[(Redis / PostgreSQL)]
```

## Approach and related projects

The cluster entry on `3081` forwards requests to the execution node's local DSH service on `3080`. Session operations use the official DSH HTTP API, WebSocket, and Gateway. The plugin manages ownership, routing, and event aggregation across nodes, using official stream message types and parsers.

| Integration                           | Characteristics                                                                             | Choice for this plugin                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| HTTP API / WebSocket forwarding       | Uses DSH's network protocols and native request handling; adds a local network call         | Current approach; check API and protocol compatibility when upgrading DSH |
| In-process Connection / Gateway calls | Removes the local network call; requires adapting to service methods, Peers, and lifecycles | Optional optimization; the existing forwarding remains in place           |

| Project                                                                                                         | Main purpose                                                              | Relationship to dsh-cluster                                                                      |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **dsh-cluster**                                                                                                 | Assign sessions to DSH execution nodes and operate them through any entry | Provides session ownership and routing across nodes                                              |
| [dsh-remote-hub](https://github.com/XiaoPb/dsh-remote-hub)                                                      | Operate a selected DSH Host through a separate remote entry               | Host-oriented remote access; a reference for official Gateway integration and connection cleanup |
| [dsh-full-remote](https://github.com/JUANWANG-BUAA/dsh-full-remote)                                             | Put a separate reverse proxy in front of native DSH Web                   | Targets one DSH backend; a reference for HTTP / WebSocket proxying                               |
| [ds-harness-remote](https://github.com/liguobao/ds-harness-remote)                                              | Connect to a selected Host over P2P / Relay                               | Provides access from other devices, with the client selecting the Host                           |
| [dsh-hardssh](https://github.com/tiphareth0/dsh-hardssh) / [dsh-remote](https://github.com/flymysql/dsh-remote) | SSH workspaces, files, commands, and terminals                            | Route tool operations; can be added as separate plugins when needed                              |

## Development

Requires Node.js ≥ 24.9.0, pnpm ≥ 10 and < 11, and DSH 0.2.2-rc.5. Run from the repository root:

```sh
pnpm install
pnpm --filter dsh-cluster-coordinator build
pnpm --filter dsh-cluster-coordinator typecheck
pnpm --filter dsh-cluster-coordinator test
```

After changing the code, rebuild, package, reinstall the plugin, and restart DSH.

## Installation and startup

Package and install the plugin from the repository root:

```sh
pnpm --filter dsh-cluster-coordinator pack --out /tmp/dsh-cluster-coordinator.tgz
dsh plugin --profile web add /tmp/dsh-cluster-coordinator.tgz
```

The plugin is disabled after installation. Copy the [environment variable example](examples/.env.example), fill in and export the required variables, then choose a configuration file:

- Redis: [cordis.patch.yml](examples/cordis.patch.yml)
- PostgreSQL: [cordis.pg.patch.yml](examples/cordis.pg.patch.yml)

Give each node a unique name and address. All nodes share the same database, cluster name, and secret. See the [configuration reference (Chinese)](CONFIG.md) for all parameters.

```sh
# Redis
dsh web --patch /path/to/cordis.patch.yml --host 127.0.0.1 --port 3080 --no-open

# PostgreSQL
dsh web --patch /path/to/cordis.pg.patch.yml --host 127.0.0.1 --port 3080 --no-open
```

Configure your existing Nginx to forward requests to port `3081` on each node. See the [Nginx configuration example](examples/nginx.conf), then open the page through Nginx.

You can also open any worker's `3081` directly; new sessions still participate in cluster placement. To connect a local DSH page to the cluster, install [dsh-cluster-client](../dsh-cluster-client/README.en.md) and configure one or more entries.
