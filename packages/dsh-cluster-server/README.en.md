# dsh-cluster-server

[中文](README.md) | English

A DSH Web server Bundle that installs `dsh-cluster-mesh` through a native YAML patch. Choose the session backend independently for each deployment.

- Uses the official DSH Web profile, plugin manager, and launcher.
- Supports Redis, PostgreSQL, and custom coordination Providers.
- Supports idle session release and takeover from failed nodes.

## Development

Requires Node.js ^24.22.3 or ≥26.13.1, pnpm ≥ 10 and < 11, and DSH 0.3.0-rc.1. From the repository root:

```sh
pnpm install
pnpm build
```

## Install and start

Install DSH and this Bundle in the deployment project. For local development:

```sh
pnpm add @deepseek-ai/dsh@0.3.0-rc.1 link:../dsh-plugins/packages/dsh-cluster-server
pnpm exec dsh plugin --profile web add "link:$PWD/node_modules/dsh-cluster-server"
```

Install a session backend separately. For example:

```sh
pnpm exec dsh plugin --profile web add @morlay/better-session@0.2.0
```

Prepare a deployment patch with node addresses and backend settings, then launch:

```sh
pnpm exec dsh --profile web --patch ./config/cordis.patch.yml --host 127.0.0.1 --port 3080 --no-open
```

The default browser entry is `http://127.0.0.1:3081`. See [CONFIG.md](CONFIG.md) for examples, backend selection, and recovery verification.
