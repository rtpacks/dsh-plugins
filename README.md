# DSH Plugins

统一管理 DeepSeek Harness（DSH）相关插件的 pnpm monorepo。每个插件独立开发、构建和打包，共享仓库工具配置。

## 环境与安装

- Node.js ≥ 24.9.0。
- pnpm ≥ 10 且 < 11；使用范围内的本机版本，不绑定具体版本。

切换到所需 Node.js 版本后，在仓库根目录执行：

```sh
corepack enable
corepack pnpm install
```

项目启用了 Node.js 版本检查，版本不满足时安装会失败。

## 目录

```text
packages/               每个子目录一个独立插件
scripts/create-plugin.ts
                        插件骨架生成器
pnpm-workspace.yaml     workspace 范围与公共依赖版本
pnpm-lock.yaml          全仓库共享锁文件
tsconfig.base.json      TypeScript 公共配置
vite.config.ts          Vite 8 / Rolldown 插件构建配置
vitest.config.ts        Vitest 测试与 V8 覆盖率配置
eslint.config.mjs       JavaScript / TypeScript 检查
```

## 创建插件

```sh
pnpm create:plugin luwu-dsh-router
pnpm install
pnpm --filter luwu-dsh-router build
```

生成器创建独立的包配置、类型检查与声明生成配置、README 和 `src/index.ts`，默认导出 Cordis 插件的 `name` 与 `apply`。目录已存在时拒绝覆盖。插件默认 private，发布前需明确许可证与发布配置。

现有 JavaScript 插件也可以直接放入 `packages/<插件名>/`。保留它自己的运行入口和必要脚本，删除子包锁文件后在根目录执行 `pnpm install`。

## 开发命令

```sh
pnpm build              # 按依赖顺序构建提供 build 脚本的插件
pnpm typecheck          # 运行插件的类型检查
pnpm test               # Vitest 执行仓库与所有插件测试
pnpm test:watch         # Vitest 监听模式
pnpm test:coverage      # V8 覆盖率，生成 HTML / LCOV 报告
pnpm lint               # 检查仓库 JavaScript / TypeScript
pnpm format             # 格式化
pnpm check              # 格式、Lint、类型、测试、构建

pnpm --filter <插件名> add <依赖>
pnpm --filter <插件名> add <仓库内插件名>@workspace:*
pnpm --filter <插件名> test
```

构建与插件类型检查跳过未提供相应脚本的插件。Vitest 收集根 `tests/**/*.test.ts` 与 `packages/*/tests/**/*.test.{ts,js,mjs}`；新建骨架没有业务测试。真实 DSH、Redis 等集成测试由各插件单独提供命令，不默认启动外部服务。

## 构建方式

源码的相对导入统一使用 `.ts` 后缀，TypeScript 配置负责构建时的扩展名重写。`scripts/` 使用 TypeScript，直接由 Node.js 24 运行，并纳入类型检查。

后端插件使用 Vite 8 library mode，以 Rolldown 构建 ESM 产物到 `lib/`。Node 内置模块、插件声明的 dependencies、optionalDependencies 与 peerDependencies 保持 external，由运行环境或包管理器提供。TypeScript 在 Vite 构建后单独生成 `.d.ts`，类型检查覆盖源代码与 TypeScript 测试。

各插件从自己的工作目录使用根 `vite.config.ts`。需要多个入口或 Web 客户端 bundle 时，再为对应插件增加专用构建配置。

## 打包与安装到 DSH

```sh
pnpm --filter <插件名> pack --out /tmp/<插件名>.tgz
dsh plugin --profile web add /tmp/<插件名>.tgz
```

生成器提供 `prepack`，打包前自动构建。各插件 README 提供功能简介、开发与安装启动流程，参数见各插件的 `CONFIG.md`。

## 已有插件

| 插件                                                                  | 功能                                                                  |
| --------------------------------------------------------------------- | --------------------------------------------------------------------- |
| [dsh-cluster-coordinator](packages/dsh-cluster-coordinator/README.md) | 协调插件：节点发现、会话分配、归属、租约和请求转发                    |
| [dsh-cluster-client](packages/dsh-cluster-client/README.md)           | 客户端插件：连接集群、成员发现和入口切换                              |
| [dsh-cluster-server](packages/dsh-cluster-server/README.md)           | 服务端 Bundle：通过原生 YAML patch 装配 coordinator，会话后端独立选择 |
