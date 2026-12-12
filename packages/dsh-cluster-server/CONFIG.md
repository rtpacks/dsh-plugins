# 配置说明

本 Bundle 只有原生 `cordis.patch.yml` 组合配置。部署参数放在 profile 的 `cordis.patch.yml` 或命令传入的 `--patch` 文件中，直接使用官方 DSH 启动命令。

- [PG 协调 + PG 会话示例](examples/cordis.pg.patch.yml)
- [Redis 协调 + PG 会话示例](examples/cordis.redis.patch.yml)
- [mesh 参数](../dsh-cluster-mesh/CONFIG.md)

## 插件组合

将本 Bundle 安装进官方 web profile。Bundle 插入一个默认禁用的 `dsh-cluster-mesh`，由部署 patch 填写必需参数并启用。DSH Web 来自官方 web profile；Bundle 不绑定会话数据库，也不要求安装 better-session。

示例使用 `@morlay/better-session` 装配 `session-rdb` 的 PG 实现。先用 `dsh plugin --profile web add @morlay/better-session@0.2.0` 安装，再应用示例。使用其他后端时，安装对应插件并用它的 patch 替换 `better-session` 行。

使用本文的 DSH 0.3 组合时，安装 better-session 0.2，并把原 patch 中的 `id: session-rdb` 改为 `id: better-session`，保留 `type: postgres` 与会话库连接参数。旧 better-session 0.1.14 与 session-rdb 0.1.13 声明的 DSH 支持范围不包含 0.3，官方安装器默认拒绝安装；尚未绕过版本检查验证旧包的实际运行兼容性。本文的组合不要求其他部署必须使用 better-session；单独装配会话后端需按所选包的接口接入。旧版会话库原地升级另行验收。

协调数据与会话数据分别选择。Redis 可以保存节点和会话归属，PG 保存对话内容。协调 namespace 默认 `dsh-cluster`；session-rdb PG 使用默认 public schema。集群节点连接同一协调数据源和同一会话数据源，nodeId 各不相同。

使用 session-rdb 0.2 时，为会话数据准备独立的 PostgreSQL 数据库，例如 `dsh_sessions`。PG 协调可连接同一 PostgreSQL 实例中的 `dsh` 数据库。首次打开会话库时，session-rdb 会校验数据库身份；若库中已被其他组件创建表却没有它的身份记录，会拒绝初始化。示例两边都使用默认 `public`，不需要新增 schema。

DSH 按官方顺序加载 Bundle patch、profile patch、Home patch 和 `--patch`。配置不再经过 TypeScript 对象和生成文件中转。节点 Home 沿用 DSH 默认 `~/.dsh` 或官方 `DSH_HOME` 设置；同一机器上的多个独立 DSH 进程使用不同 Home。端口通过官方 `--port` 和 `dsh-cluster-mesh` 的 `nodeUrl`（或 `listen`）设置。

从旧版迁移时，将原 YAML 的 id / name（`dsh-cluster-server` 或 `dsh-cluster-coordinator`）改为 `dsh-cluster-mesh`。Redis key、PG 表和默认 namespace 不变。新 `dsh-cluster-server` 是 Bundle。

## 释放与故障接管

默认 `sessionAffinity: migratable` 允许空闲释放和跨节点接管；若需固定在原执行节点不换节点，可显式设为 `pinned`（新会话仍全集群分配）。本参数不开启持久化，持久化由所选会话后端决定；使用 `migratable` 前须确认其他节点具备恢复当前会话的条件，且同一集群所有节点保持一致。`sessionAffinityMs` 从执行结束计时，执行中、待审批和有后台任务时继续保留归属，被动读取不延长时间。

收到请求的正常节点查询旧 owner 的心跳记录。心跳有效则转发；心跳超过 `heartbeatTtlMs` 未更新，则由 Provider 原子复核心跳和完整旧归属，使旧实例失效并竞争新归属。新节点通过所选会话后端恢复原会话。该过程不探测旧节点 HTTP，也不等待空闲归属保留时间。

三个时间分别配置：`heartbeatMs: 1000` 每秒上报，`heartbeatTtlMs: 10000` 十秒未上报则失效，`sessionAffinityMs: 180000` 控制健康节点执行结束后的三分钟保留。执行中持续保留归属。

旧实例失效后停止接收集群请求、取消受管会话，旧凭证无法续约或重新登记。运行中的外部命令和写操作需由业务或执行环境处理幂等与隔离。

## 组合恢复验证

从插件仓库执行：

```sh
pnpm --filter dsh-cluster-server test:recovery
pnpm --filter dsh-cluster-server test:recovery redis
```

脚本在 Linux 上执行，启动临时 Docker PostgreSQL、两个直接由官方 CLI 启动的 DSH worker 和官方模拟模型，使用原生 YAML patch；Redis 组合另外启动 Docker Redis。测试覆盖自动 sessionAffinityMs 释放、待审批与生成中保留、跨节点历史恢复与续聊，以及生成中 SIGKILL 后等待心跳过期、存活节点自动接管并完成新一轮。使用官方 Web Connection 验证存活入口重新连接并保持稳定。另覆盖 SIGSTOP 暂停整个 worker、心跳失效后接管，以及 SIGCONT 恢复旧进程后拒绝旧归属。

PG 镜像默认 registry.intra.zhiqiansec.net/scmdb-base/postgres:14.5，可通过 DSH_TEST_PG_IMAGE 覆盖；Redis 镜像通过 DSH_TEST_REDIS_IMAGE 覆盖。测试使用临时数据库、public schema 和默认 dsh-cluster namespace，结束后删除容器并打印结果路径。

两种组合均使用 PG 保存会话；其他会话数据库、文件恢复、实际多机故障和 PG 主备切换另行验收。

测试创建独立的临时 profile，并从仓库的 `pnpm-lock.yaml` 固定 Morlay 依赖版本，避免新发布的传递依赖改变同一轮恢复测试。实际部署也应保留 profile 的锁文件。

## 后续事项

- [ ] **低优先级：故障接管后的自动续跑。** 当前接管会恢复原会话及已保存历史，被中断的执行由用户重新发送消息继续。后续评估复用 DSH 官方 `@deepseek-ai/dsh-session-auto-resume`，将启动时恢复能力适配到新 owner 接管后的触发流程，并验证重复触发及用户主动停止等情况。本阶段暂不实现。
