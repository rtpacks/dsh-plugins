# DSH 插件仓库约定

- 本仓库使用 pnpm workspace；仅维护根目录的 `pnpm-lock.yaml`，不提交 npm/yarn 锁文件。
- 每个插件放在 `packages/<插件名>/`，拥有独立的 `package.json`、README 和构建产物。
- Node.js 和 pnpm 的支持范围以根 `package.json` 的 `engines` 为准；不设置 `packageManager` 或精确版本绑定。
- 新插件默认使用 TypeScript、ESM 和 Cordis `name` / `apply` 导出；现有插件迁入时可保留 JavaScript。
- TypeScript 源文件的相对导入使用 `.ts` 后缀；`scripts/` 中的脚本使用 TypeScript，并纳入类型检查。引用构建产物时使用产物实际的 `.js` 后缀。
- 构建使用 Vite 8 的 Rolldown 内核与根 `vite.config.ts`，Node 内置模块及声明的运行依赖保持 external；类型声明由 TypeScript 单独生成。
- 测试使用 Vitest，插件测试放在 `packages/<插件名>/tests/*.test.ts`；根 `pnpm test` 统一执行，覆盖率使用 V8 provider。
- 公共开发依赖版本在 `pnpm-workspace.yaml` 的 catalog 管理；仓库内插件依赖使用 `workspace:*`。
- Cordis 作为插件的 peer dependency 和开发依赖；插件实际使用的 DSH 包按需声明，README 的开发环境说明所需 DSH 版本。
- 通过 Cordis 的 effect、事件注册和 disposer 管理资源；清理监听器、连接、定时器和服务。
- 插件 README 只保留功能简介、开发和安装启动流程；参数及必要使用条件放在独立的 CONFIG.md，通过 README 链接。README 不写内部实现、测试结果或开发过程记录。涉及会话、转发、重连和并发的改动应验证对应行为。
- 提交前运行 `pnpm check`；需要真实 DSH、Redis 或外部服务的检查由插件自行提供专用命令，并如实报告执行范围。
- 不提交密钥、Token、运行日志或 DSH 会话数据。新插件默认 private，发布前明确许可证和发布配置。
