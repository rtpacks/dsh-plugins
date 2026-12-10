# dsh-cluster-server

[中文](README.md) | English

A DSH Web server bundle that combines `dsh-cluster-coordinator` with the session backend selected by the deployment, including worker startup and process supervision.

- Uses the official DSH Web profile and plugin composition.
- Supports Redis, PostgreSQL or an external coordination Provider.
- Installs and configures session storage independently of coordination.
- Confirms a worker process has exited before recording its retirement for takeover.

## Development

Requires Linux, Node.js ≥ 24.9.0, pnpm ≥ 10 and < 11, and DSH 0.2.2-rc.5. From the repository root:

```sh
pnpm install
pnpm build
pnpm --filter dsh-cluster-server test
```

## Installation and startup

Install `@deepseek-ai/dsh` and this bundle in your runtime project. For local development:

```sh
pnpm add @deepseek-ai/dsh@0.2.2-rc.5 link:../dsh-plugins/packages/dsh-cluster-server
```

Prepare a worker configuration, then run:

```sh
pnpm exec dsh-cluster-server setup ./config/worker.ts
pnpm exec dsh-cluster-server start ./config/worker.ts
```

`setup` uses DSH's plugin manager to install this bundle and the selected session backend into the worker's Web profile. The default browser entry is `http://127.0.0.1:3081`.

See [CONFIG.md](CONFIG.md) for configuration, backend examples and deployment requirements.
