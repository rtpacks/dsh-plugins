# dsh-cluster-server

中文 | [English](README.en.md)

DSH Web 的服务端运行 Bundle，组合 `dsh-cluster-coordinator` 与部署选择的会话后端，提供节点启动和进程监督。

- 使用 DSH 官方 Web profile 和插件装配方式。
- 集群协调支持 Redis、PostgreSQL 或自定义 Provider。
- 会话后端独立选择，通过配置安装对应包和应用 patch。
- DSH 进程退出后，确认退出并登记，供其他节点恢复会话。

## 开发

需要 Linux、Node.js ≥ 24.9.0、pnpm ≥ 10 且 < 11，以及 DSH 0.2.2-rc.5。从仓库根目录执行：

```sh
pnpm install
pnpm build
pnpm --filter dsh-cluster-server test
```

## 安装与启动

在运行工程中安装 `@deepseek-ai/dsh` 和本 Bundle。当前仓库开发时可使用本地链接：

```sh
pnpm add @deepseek-ai/dsh@0.2.2-rc.5 link:../dsh-plugins/packages/dsh-cluster-server
```

准备一份节点配置，再执行：

```sh
pnpm exec dsh-cluster-server setup ./config/worker.ts
pnpm exec dsh-cluster-server start ./config/worker.ts
```

`setup` 使用 DSH 官方插件管理命令，在节点的 Web profile 安装本 Bundle 和选定的会话后端。默认访问入口为 `http://127.0.0.1:3081`。

配置格式、数据库示例与部署条件见 [CONFIG.md](CONFIG.md)。
