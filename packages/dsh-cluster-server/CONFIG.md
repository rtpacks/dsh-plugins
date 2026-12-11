# 配置说明

本 Bundle 只有原生 `cordis.patch.yml` 组合配置。部署参数放在 profile 的 `cordis.patch.yml` 或命令传入的 `--patch` 文件中，直接使用官方 DSH 启动命令。

- [PG 协调 + PG 会话示例](examples/cordis.pg.patch.yml)
- [Redis 协调 + PG 会话示例](examples/cordis.redis.patch.yml)
- [mesh 参数](../dsh-cluster-mesh/CONFIG.md)

## 插件组合

将本 Bundle 安装进官方 web profile。Bundle 插入一个默认禁用的 `dsh-cluster-mesh`，由部署 patch 填写必需参数并启用。DSH Web 来自官方 web profile；Bundle 不绑定会话数据库，也不要求安装 better-session。

示例使用 `@morlay/better-session` 装配 `session-rdb` 的 PG 实现。先用 `dsh plugin --profile web add @morlay/better-session@0.1.14` 安装，再应用示例。使用其他后端时，安装对应插件并用它的 patch 替换 `session-rdb` 行。

协调数据与会话数据分别选择。Redis 可以保存节点和会话归属，PG 保存对话内容。协调 namespace 默认 `dsh-cluster`；session-rdb PG 使用默认 public schema。集群节点连接同一协调数据源和同一会话数据源，nodeId 各不相同。

DSH 按官方顺序加载 Bundle patch、profile patch、Home patch 和 `--patch`。配置不再经过 TypeScript 对象和生成文件中转。节点 Home 沿用 DSH 默认 `~/.dsh` 或官方 `DSH_HOME` 设置；同一机器上的多个独立 DSH 进程使用不同 Home。端口通过官方 `--port` 和 `dsh-cluster-mesh` 的 `nodeUrl`（或 `listen`）设置。

从旧版迁移时，将原 YAML 的 id / name（`dsh-cluster-server` 或 `dsh-cluster-coordinator`）改为 `dsh-cluster-mesh`。Redis key、PG 表和默认 namespace 不变。新 `dsh-cluster-server` 是 Bundle。

## 释放与故障接管

默认 `sessionAffinity: migratable` 允许空闲释放和跨节点接管；若需固定在原执行节点不换节点，可显式设为 `pinned`（新会话仍全集群分配）。本参数不开启持久化，持久化由所选会话后端决定；使用 `migratable` 前须确认其他节点具备恢复当前会话的条件，且同一集群所有节点保持一致。`idleMs` 从执行结束计时，执行中、待审批和有后台任务时继续保留归属，被动读取不延长时间。

收到请求的正常节点查询旧 owner 的心跳和租约。旧 owner 已失效时，mesh 从注册记录读取旧地址，用 `/cluster/health` 做限时探测。旧实例仍报告健康或返回异常格式时，本次接管停止。不可达、明确返回 node-fenced，或地址已运行新实例时，Provider 原子复核旧归属 token、会话租约和节点租约后将旧实例标为失效，再竞争新归属。

旧实例失去租约后停止接收集群请求、取消受管会话，旧 token 也无法续约或重新登记。该流程不依赖本机父进程、手工退出确认或额外的守护端口。

租约接管依赖各节点遵守租约，远程探测失败表示不可达。它不负责关闭物理机器，也不回滚已发出的外部操作；运行中的命令、数据库写入等外部副作用仍需业务幂等或执行环境隔离。文件恢复暂缓。

## 组合恢复验证

从插件仓库执行：

```sh
pnpm --filter dsh-cluster-server test:recovery
pnpm --filter dsh-cluster-server test:recovery redis
```

脚本在 Linux 上执行，启动临时 Docker PostgreSQL、两个直接由官方 CLI 启动的 DSH worker 和官方模拟模型，使用原生 YAML patch；Redis 组合另外启动 Docker Redis。测试覆盖自动 idleMs 释放、待审批与生成中保留、跨节点历史恢复与续聊，以及生成中 SIGKILL 后等待心跳过期、存活节点自动接管并完成新一轮。另覆盖 SIGSTOP 暂停整个 worker、探测超时后接管，以及 SIGCONT 恢复旧进程后拒绝旧归属。

PG 镜像默认 registry.intra.zhiqiansec.net/scmdb-base/postgres:14.5，可通过 DSH_TEST_PG_IMAGE 覆盖；Redis 镜像通过 DSH_TEST_REDIS_IMAGE 覆盖。测试使用临时数据库、public schema 和默认 dsh-cluster namespace，结束后删除容器并打印结果路径。

两种组合均使用 PG 保存会话；其他会话数据库、文件恢复、实际多机故障和 PG 主备切换另行验收。
