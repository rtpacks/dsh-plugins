# dsh-cluster-coordinator

中文 | [English](README.en.md)

让多个 DSH 节点共同提供服务，按会话分配执行节点，无需修改 DSH 源码。

- 从任意节点进入，都能对同一个会话发送消息、查看状态、停止和审批。
- 多个页面可以同时观看对话，查看已生成的内容并持续接收更新，支持断线重连。
- 新会话优先分配到负载较低的节点，每个节点可以设置执行并发和会话数量上限。
- 可选 Redis 或 PostgreSQL 记录节点和会话分配信息。

```mermaid
flowchart TD
    N[Nginx] --> A[DSH A]
    N --> B[DSH B]
    N --> C[DSH C]
    A --> R
    B --> R
    C --> R
    R["dsh-cluster / 分布式协调"] --> DB[(Redis / PostgreSQL)]
```

## 方案与相关项目

当前采用 `3081` 集群入口转发到执行节点本机 `3080` 的方式。会话业务操作继续走 DSH 官方 HTTP API、WebSocket 和 Gateway，集群插件负责节点归属、路由及多节点事件聚合；流消息的类型和解析复用官方协议。

| 接入方式                            | 特点                                                       | 本插件的选择                              |
| ----------------------------------- | ---------------------------------------------------------- | ----------------------------------------- |
| HTTP API / WebSocket 转发           | 通过网络协议对接 DSH，保留原生请求处理；多一次本机网络调用 | 当前采用，升级 DSH 时验证接口和协议兼容性 |
| 进程内调用官方 Connection / Gateway | 省去本机网络调用，需要适配服务方法、Peer 和生命周期        | 作为可选优化，暂不替换现有转发            |

| 项目                                                                                                            | 主要用途                                        | 与 dsh-cluster 的区别                                       |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------- |
| **dsh-cluster**                                                                                                 | 按会话分配 DSH 执行节点，从任意入口操作同一会话 | 提供会话归属与多节点路由                                    |
| [dsh-remote-hub](https://github.com/XiaoPb/dsh-remote-hub)                                                      | 连接并操作选定的 DSH Host，提供独立远程入口     | 面向目标 Host 的远程访问，可参考官方 Gateway 接入和连接清理 |
| [dsh-full-remote](https://github.com/JUANWANG-BUAA/dsh-full-remote)                                             | 在原生 DSH Web 前提供独立反向代理入口           | 面向单个 DSH 后端，可参考 HTTP / WebSocket 代理             |
| [ds-harness-remote](https://github.com/liguobao/ds-harness-remote)                                              | 通过 P2P / Relay 连接选定的 Host                | 面向跨设备连接，客户端选择目标 Host                         |
| [dsh-hardssh](https://github.com/tiphareth0/dsh-hardssh) / [dsh-remote](https://github.com/flymysql/dsh-remote) | SSH 远程工作区、文件、命令和终端                | 路由的是工具操作，可按需作为独立插件组合                    |

## 开发

需要 Node.js ≥ 24.9.0、pnpm ≥ 10 且 < 11，以及 DSH 0.2.2-rc.5。在仓库根目录执行：

```sh
pnpm install
pnpm --filter dsh-cluster-coordinator build
pnpm --filter dsh-cluster-coordinator typecheck
pnpm --filter dsh-cluster-coordinator test
```

修改代码后，重新构建、打包、安装插件并重启 DSH。

## 安装与启动

在仓库根目录打包并安装：

```sh
pnpm --filter dsh-cluster-coordinator pack --out /tmp/dsh-cluster-coordinator.tgz
dsh plugin --profile web add /tmp/dsh-cluster-coordinator.tgz
```

安装后默认禁用。复制 [环境变量示例](examples/.env.example)，填写并导出所需变量；选择一份配置文件：

- Redis：[cordis.patch.yml](examples/cordis.patch.yml)
- PostgreSQL：[cordis.pg.patch.yml](examples/cordis.pg.patch.yml)

每个节点使用不同的名称和地址，共用相同的数据库、集群名称和密钥。完整参数见 [配置说明](CONFIG.md)。

```sh
# Redis
dsh web --patch /path/to/cordis.patch.yml --host 127.0.0.1 --port 3080 --no-open

# PostgreSQL
dsh web --patch /path/to/cordis.pg.patch.yml --host 127.0.0.1 --port 3080 --no-open
```

将现有 Nginx 的请求转发到各节点的 `3081` 端口，参考 [Nginx 配置示例](examples/nginx.conf)。访问 Nginx 对应的页面地址即可使用。

也可以直接访问任意 worker 的 `3081`，新会话同样参与集群分配。本机 DSH 页面连接远程集群时，安装 [dsh-cluster-client](../dsh-cluster-client/README.md)，配置一个或多个入口即可。
