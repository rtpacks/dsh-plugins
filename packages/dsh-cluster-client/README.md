# dsh-cluster-client

中文 | [English](README.en.md)

让本机 DSH Web 页面连接远程 DSH 集群。配置一个或多个 worker 地址即可，连接后自动发现其他入口；发送消息、订阅和审批通过集群处理。

- 本机只启用 client 时，会话由集群中的 worker 执行。
- 本机同时启用 server、注册到同一集群后，也参与会话分配。
- 入口不可用时切换到其他成员，让 DSH 重新建立订阅。
- 全部入口不可用时返回错误，不自动切换成本机执行。

## 开发

需要 Node.js ^24.22.3 或 ≥26.13.1、pnpm ≥ 10 且 < 11，以及 DSH 0.3.0-rc.1。在仓库根目录执行：

```sh
pnpm install
pnpm --filter dsh-cluster-client build
pnpm --filter dsh-cluster-client typecheck
pnpm --filter dsh-cluster-client test
```

## 安装与启动

```sh
pnpm --filter dsh-cluster-client pack --out /tmp/dsh-cluster-client.tgz
dsh plugin --profile web add /tmp/dsh-cluster-client.tgz
```

在该 profile 的 `cordis.patch.yml` 中启用：

```yaml
- id: dsh-cluster-client
  disabled: false
  config:
    members:
      - http://node-a:3081
      - http://node-b:3081
      - http://node-c:3081
```

```sh
dsh web --host 127.0.0.1 --port 3080 --no-open
```

打开本机 DSH 页面。客户端无需 Redis / PostgreSQL 地址或集群密钥。完整参数及使用范围见 [配置说明](CONFIG.md)。
