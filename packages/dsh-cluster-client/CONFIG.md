# 配置说明

安装后默认禁用，在 profile 的 `cordis.patch.yml` 中配置 `id: dsh-cluster-client`、`disabled: false` 及完整 `config`。

| 参数               | 默认值    | 说明                                                  |
| ------------------ | --------- | ----------------------------------------------------- |
| `members`          | 必填      | 一个或多个 worker 的 HTTP(S) 地址，包含端口，不带路径 |
| `connectTimeoutMs` | `3000`    | 入口发现、连接和 WebSocket 握手超时，单位毫秒         |
| `heartbeatMs`      | `5000`    | 入口检查间隔，单位毫秒                                |
| `maxSocketBytes`   | `8388608` | WebSocket 单帧及积压数据大小上限，单位字节            |

## 节点选择

客户端按配置顺序尝试入口，连接成功后通过 `/cluster/members` 获取其他健康成员。可只配置一个入口；该入口首次连接前就不可用时，需要提供备用地址。发现的成员保留在当前进程内，重启后从配置重新发现。

连接保持在当前健康入口。入口失效后尝试其他成员，已有 WebSocket 一起关闭，由 DSH 的重连流程重新订阅。发送消息等写操作失败时不会自动重放；重试应保留原请求的去重标识。

成员地址需能被本机 DSH 进程访问。浏览器连接本机，由 client 转发到 worker，因此无需浏览器跨域连接 worker。

## 本机参与执行

只启用 client 时，本机不会注册为 worker。要参与执行，另外启用 `dsh-cluster-coordinator`，配置唯一 `nodeId`、其他 worker 可达的 `advertiseUrl`，并连接相同协调后端与 namespace。只安装 server 包而未启用，不会参与执行。

## 访问与使用范围

本地转发入口受本机 DSH Connection 的认证和来源检查保护。只允许转发 API 路径；本机的页面及插件资源继续由本机 DSH 提供。

页面部署在 `/ui/` 等路径下时，沿用 DSH 的页面目录解析规则，API 和聊天 WebSocket 自动保留该前缀，无需额外配置。反向代理需剥离前缀后再转给本机 DSH，同时转发 WebSocket 升级请求，并将 `/ui` 重定向到 `/ui/`。`members` 仍填写 worker 的 HTTP(S) 地址，不带路径。

当前接入 DSH Web 的官方客户端传输扩展，支持 HTTP API 和聊天 WebSocket。Electron Desktop 的客户端装配尚未接入。两端使用一致的 DSH 版本和业务插件。

server 当前对会话创建的 `cwd` 形式提供支持；使用 `workspaceId` 的原生工作区创建流程仍需适配，详见 server 的配置说明。二进制请求可通过本地转发入口发送；不经过 Connection 传输的直接下载链接和其他独立 WebSocket 路径尚未做远端映射。

安装两个插件不会把本机已有会话自动搬入集群，也不改变此前会话的归属。
