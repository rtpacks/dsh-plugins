# dsh-cluster

中文 | [English](README.en.md)

让多个 DSH 节点共同提供服务，按会话分配执行节点，无需修改 DSH 源码。

- 从任意节点进入，都能对同一个会话发送消息、查看状态、停止和审批。
- 多个页面可以同时观看对话，查看已生成的内容并持续接收更新，支持断线重连。
- 新会话优先分配到负载较低的节点，每个节点可以设置执行并发和会话数量上限。
- 支持设置会话结束后的保留时间；配置共享会话存储后，空闲会话可以在其他节点恢复。
- 可选 Redis 或 PostgreSQL 记录节点和会话分配信息。

```mermaid
flowchart TD
    N[Nginx] --> A[DSH A]
    N --> B[DSH B]
    N --> C[DSH C]
    A --> R
    B --> R
    C --> R
    R["dsh-cluster / 分布式协调"] --> Redis[(Redis)]
    A --> P
    B --> P
    C --> P
    P[现有持久化插件] --> DB[(PostgreSQL)]
```

图中以 Redis 协调、PostgreSQL 保存会话为例，持久化插件需单独接入。

## 开发

需要 Node.js ≥ 24.9.0、pnpm ≥ 10 且 < 11，以及 DSH 0.2.2-rc.5。在仓库根目录执行：

```sh
pnpm install
pnpm --filter dsh-cluster build
pnpm --filter dsh-cluster typecheck
pnpm --filter dsh-cluster test
```

修改代码后，重新构建、打包、安装插件并重启 DSH。

## 安装与启动

在仓库根目录打包并安装：

```sh
pnpm --filter dsh-cluster pack --out /tmp/dsh-cluster.tgz
dsh plugin --profile web add /tmp/dsh-cluster.tgz
```

复制 [环境变量示例](examples/.env.example)，填写并导出所需变量；选择一份配置文件：

- Redis：[cordis.patch.yml](examples/cordis.patch.yml)
- PostgreSQL：[cordis.pg.patch.yml](examples/cordis.pg.patch.yml)

每个节点使用不同的名称和地址，共用相同的数据库、集群名称和密钥。完整参数见 [配置说明](CONFIG.md)。

```sh
# Redis
dsh web --patch /path/to/cordis.patch.yml --host 127.0.0.1 --port 3080 --no-open

# PostgreSQL
dsh web --patch /path/to/cordis.pg.patch.yml --host 127.0.0.1 --port 3080 --no-open
```

将现有 Nginx 的请求转发到各节点的 `9100` 端口，参考 [Nginx 配置示例](examples/nginx.conf)。访问 Nginx 对应的页面地址即可使用。
