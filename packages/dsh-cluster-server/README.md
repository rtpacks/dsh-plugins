# dsh-cluster-server

中文 | [English](README.en.md)

DSH Web 的服务端 Bundle，通过原生 YAML patch 装配 `dsh-cluster-mesh`。会话后端由部署独立选择。

- 使用 DSH 官方 Web profile、插件安装与启动命令。
- 集群协调支持 Redis、PostgreSQL 或自定义 Provider。
- 支持空闲会话释放和故障节点的会话接管。

## 开发

需要 Node.js ^24.22.3 或 ≥26.13.1、pnpm ≥ 10 且 < 11，以及 DSH 0.3.0-rc.1。从仓库根目录执行：

```sh
pnpm install
pnpm build
```

## 安装与启动

在运行工程安装 DSH 与本 Bundle。当前仓库开发时可使用本地链接：

```sh
pnpm add @deepseek-ai/dsh@0.3.0-rc.1 link:../dsh-plugins/packages/dsh-cluster-server
pnpm exec dsh plugin --profile web add "link:$PWD/node_modules/dsh-cluster-server"
```

选择会话后端并安装；例如使用 better-session：

```sh
pnpm exec dsh plugin --profile web add @morlay/better-session@0.2.0
```

准备部署 patch，填写节点地址与所选后端的参数，再启动：

```sh
pnpm exec dsh --profile web --patch ./config/cordis.patch.yml --host 127.0.0.1 --port 3080 --no-open
```

默认页面入口为 `http://127.0.0.1:3081`。配置示例、替换后端与恢复验证流程见 [CONFIG.md](CONFIG.md)。
