# 配置说明

节点配置是默认导出对象的 TypeScript 文件。PG 示例见 [pg.config.ts](examples/pg.config.ts)，Redis 协调示例见 [redis.config.ts](examples/redis.config.ts)。两个示例都使用 PG 保存会话；部署可以替换为其他兼容 DSH 的会话后端。

| 参数                      | 说明                                                                                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `home`                    | 此节点独立的 DSH Home，不能与另一运行进程共用。                                                                                             |
| `nativePort`              | DSH Web 本机端口，监听 loopback，例如 3080。                                                                                                |
| `profile`                 | 已初始化的 Web profile，默认 web。首次 setup 使用默认 web 模板。自定义名称需先用官方方式初始化 Web profile。                                |
| `cluster`                 | coordinator 配置，见 [协调插件参数](../dsh-cluster-coordinator/CONFIG.md)。集群入口默认为 3081。                                            |
| `sessionBackend.packages` | 可选；setup 安装的会话后端包或 Bundle。省略时保留原 profile 后端。                                                                          |
| `sessionBackend.patches`  | 可选后端的完整 DSH patch 列表，交给官方 Loader 应用。                                                                                       |
| `createProvider`          | provider 为 external 时，返回带 connect / close 的 ClusterProvider 实例，供监督进程登记退出。子 DSH 进程也须在 profile 中装配相同协调后端。 |

协调后端与会话后端分别选择。例如 Redis 可以记录节点和会话归属，session-rdb PG 保存对话内容。Bundle 本身不依赖 better-session；它只在 PG 示例、测试及部署选择的包列表中出现。

不配置 namespace 时沿用 `dsh-cluster`；session-rdb PG 示例沿用 public schema。所有集群节点的协调配置和会话数据来源须一致，nodeId 各不相同。

## 安装组合

`setup` 通过 `dsh plugin --profile web add` 安装选定的后端及本 Bundle，本 Bundle 的 patch 提供 coordinator 行，启动配置启用该行。安装阶段采用本地链接到运行工程已安装的 Bundle，因此部署后需保留这个安装目录。客户端独立安装 `dsh-cluster-client`。

`start` 将部署参数生成到 `<home>/worker.patch.yml`，权限为 0600，然后以官方 CLI 启动 DSH。生成 patch 覆盖 coordinator 和显式选择的会话后端；其他配置保留在 profile 的 cordis.patch.yml 中。

从旧协调插件迁移时，将原 YAML 的 id / name 从 dsh-cluster-server 改为 dsh-cluster-coordinator。Redis key、PG 表和默认 namespace 不变。新 dsh-cluster-server 是运行 Bundle，不再是原来的协调插件。

## 粘性释放与进程监督

`cluster.idleMs` 从执行结束计时。执行中、待审批和有后台任务的会话保留归属；被动读取不延长时间。启用 sharedPersistence 前，确认所选会话后端和运行资源能在另一节点恢复。

worker 通过父子 IPC 通报本次 instanceId；启动器核对健康状态后报告 ready。DSH 退出后，启动器确认主进程及同进程组已退出，再通过所选 ClusterProvider 登记 fencing。其他节点在收到请求时自动获得归属并重建会话。无法确认退出或登记失败时，不报告接管条件已满足。

进程监督目前限 Linux，可由 systemd 托管，见 [worker.service.example](deploy/worker.service.example)。整机断电、网络隔离或监督进程本身被杀，需要部署平台另行确认原实例已停止或隔离；HTTP 不通本身不触发确认。

## 组合恢复验证

在本仓库执行：

```sh
pnpm --filter dsh-cluster-server test:recovery
# Redis 协调 + PG 会话
pnpm --filter dsh-cluster-server test:recovery redis
```

脚本启动临时 Docker PostgreSQL、两个独立 DSH worker 和官方模拟模型，覆盖自动 idleMs 释放、待审批与生成中保留、跨节点历史恢复与续聊，以及生成中 SIGKILL 后启动器自动确认退出、存活节点接管并完成新一轮。

Redis 测试镜像可通过 DSH_TEST_REDIS_IMAGE 覆盖。默认 PG 测试镜像为本地已有的 registry.intra.zhiqiansec.net/scmdb-base/postgres:14.5，可通过 DSH_TEST_PG_IMAGE 改为 postgres:14 等兼容镜像。每轮使用独立临时数据库及默认 public schema / dsh-cluster namespace，结束后删除容器并打印结果路径。

测试只验证所声明的 PG 组合；不验证其他存储实现、文件恢复、工具外部副作用、整机故障或 PG 主备切换。
