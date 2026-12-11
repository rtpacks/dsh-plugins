# 配置说明

参数填写在配置文件的 `config` 下。完整示例：

- [Redis 配置](examples/cordis.patch.yml)
- [PostgreSQL 配置](examples/cordis.pg.patch.yml)
- [环境变量](examples/.env.example)
- [Nginx 配置](examples/nginx.conf)

## 节点与访问地址

| 参数             | 默认值           | 说明                                                                   |
| ---------------- | ---------------- | ---------------------------------------------------------------------- |
| `nodeId`         | 必填             | 节点名称，各节点不同；支持字母、数字、下划线、点和短横线               |
| `advertiseUrl`   | 必填             | 其他节点可访问的本节点地址，如 `http://node-a.internal:3081`，不带路径 |
| `secret`         | 必填             | 所有节点共用的密钥，至少 32 字节                                       |
| `listenHost`     | `127.0.0.1`      | 监听地址；跨机器部署可填写内网地址或 `0.0.0.0`                         |
| `listenPort`     | `3081`           | 插件入口端口，Nginx 转发到此端口                                       |
| `allowedOrigins` | `[advertiseUrl]` | 浏览器访问来源，如 `https://luwu.example.com`，不带路径                |

本机 DSH 使用 `127.0.0.1:3080`，插件默认使用独立的 `3081` 端口。节点通过数据库自动发现彼此，无需配置节点列表。各节点保持相同的 DSH 版本、模型和插件配置。

访问控制由现有平台或 Nginx 提供。`3080` 端口保留为本机访问，节点间转发地址仅对集群内开放；Nginx 示例包含内部转发路径的屏蔽配置。

## 数据库

| 参数                     | 默认值                 | 说明                                                  |
| ------------------------ | ---------------------- | ----------------------------------------------------- |
| `provider`               | `redis`                | 选择 `redis`、`pg`；自行提供协调服务时使用 `external` |
| `redis.url`              | 选择 Redis 时必填      | 连接地址，支持 `redis://` 和 `rediss://`              |
| `redis.namespace`        | `dsh-cluster`          | 集群名称，同一集群所有节点一致                        |
| `redis.connectTimeoutMs` | `5000`                 | 连接超时，单位毫秒                                    |
| `pg.url`                 | 选择 PostgreSQL 时必填 | 连接地址，支持 `postgres://` 和 `postgresql://`       |
| `pg.namespace`           | `dsh-cluster`          | 集群名称，同一集群所有节点一致                        |
| `pg.maxConnections`      | `10`                   | 每个节点的数据库连接数上限                            |
| `pg.connectTimeoutMs`    | `5000`                 | 连接超时，单位毫秒                                    |
| `pg.queryTimeoutMs`      | `5000`                 | 查询、锁等待和空闲事务超时，单位毫秒                  |

Redis 与 PostgreSQL 任选一种，同一集群使用相同的类型、连接地址和集群名称。选择 PostgreSQL 时无需连接 Redis。

PostgreSQL 需要 14 或更高版本，首次启动自动创建所需表，数据库账号需有建表权限。切换数据库前停止所有节点；已有会话分配信息不会自动迁移。

## 会话分配与保留时间

| 参数                | 默认值                         | 说明                                                                              |
| ------------------- | ------------------------------ | --------------------------------------------------------------------------------- |
| `sharedPersistence` | `false`                        | 允许空闲释放和跨节点接管；部署须具备共享会话后端及恢复条件。                      |
| `probeTimeoutMs`    | `1000`                         | 心跳失效后探测旧节点的超时，单位毫秒。                                            |
| `idleMs`            | `1800000`（30 分钟）           | 会话执行结束后的节点保留时间，单位毫秒；仅在启用空闲释放时生效，默认保持原节点    |
| `maxRuns`           | `8`                            | 每个节点同时执行的会话数上限，超出后等待                                          |
| `maxSessions`       | `1000`                         | 每个节点分配的会话数上限                                                          |
| `heartbeatMs`       | `5000`                         | 节点状态更新间隔，单位毫秒                                                        |
| `leaseMs`           | `30000`                        | 节点和会话分配的有效期，单位毫秒，至少为 `heartbeatMs` 的三倍                     |
| `workspaceRoot`     | `$DSH_HOME/cluster-workspaces` | 新会话工作目录的根路径；未设置 `DSH_HOME` 时使用当前目录下的 `cluster-workspaces` |

保留时间从执行结束开始计算。查看会话、打开页面和节点状态更新不会延长这段时间；仍在执行、等待审批或有后台任务的会话继续留在当前节点。

## 请求限制

| 参数               | 默认值             | 说明                                                       |
| ------------------ | ------------------ | ---------------------------------------------------------- |
| `requestTimeoutMs` | `30000`            | 内部请求超时及签名有效时间，单位毫秒                       |
| `maxBodyBytes`     | `4194304`（4 MiB） | 消息请求大小上限；文件上传采用流式转发                     |
| `maxSocketBytes`   | `8388608`（8 MiB） | WebSocket 单帧及待发送数据上限，超出后断开连接，页面可重连 |
| `maxStreams`       | `256`              | 每条 WebSocket 连接的订阅及请求流数量上限                  |

## 环境变量

示例配置通过以下变量读取参数。启动 DSH 前需将变量导出到当前进程环境，插件不会自动加载 `.env` 文件。

| 环境变量                    | 对应参数                      | 各节点是否相同           |
| --------------------------- | ----------------------------- | ------------------------ |
| `DSH_CLUSTER_REDIS_URL`     | `redis.url`                   | 相同，仅 Redis 使用      |
| `DSH_CLUSTER_DATABASE_URL`  | `pg.url`                      | 相同，仅 PostgreSQL 使用 |
| `DSH_CLUSTER_SECRET`        | `secret`                      | 相同                     |
| `DSH_CLUSTER_PUBLIC_ORIGIN` | `allowedOrigins` 中的页面来源 | 相同                     |
| `DSH_CLUSTER_NODE_ID`       | `nodeId`                      | 不同                     |
| `DSH_CLUSTER_ADVERTISE_URL` | `advertiseUrl`                | 不同                     |

## 使用范围

当前支持会话创建、发送消息、查看状态、停止、审批、多页面观看和会话列表查询。

创建新会话时省略会话 ID，或指定尚未使用的 ID。暂不支持通过 `workspaceId` 创建会话或复制会话（fork）。已有会话接入集群时，需要先登记所属节点。

`GET /cluster/health` 可用于健康检查；节点失去有效分配时返回 `503`。

## 自动故障接管

请求到达正常节点后，若原会话 owner 的心跳及租约失效，coordinator 从注册记录读取旧地址并限时探测。确认不可达或旧实例已失效后，Provider 原子检查旧 token 和过期租约，登记旧实例失效，再分配新归属。其他节点随后通过已配置的会话后端恢复原 session。旧节点仍报告健康或探测返回意外响应时，本次接管停止。

启用 `sharedPersistence` 后该路径自动生效，无需独立监督器或手工 confirmFenced。Provider 的 retireExpired 方法实现过期实例的原子校验；自定义 Provider 也需实现 getNode 和 retireExpired。各节点必须遵守租约；旧实例失去租约后取消受管会话并拒绝旧 token。已经发出的外部工具操作仍需业务幂等或执行环境隔离。
