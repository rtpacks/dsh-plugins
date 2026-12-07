import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { format } from 'prettier';
import prettierConfig from '../prettier.config.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2).filter((arg) => arg !== '--');

async function main() {
  const [name] = args;
  if (args.length !== 1 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name ?? '')) {
    throw new Error('用法：pnpm create:plugin <插件名>，例如 pnpm create:plugin luwu-dsh-router');
  }

  const directory = join(root, 'packages', name);
  try {
    await mkdir(directory);
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new Error(`目录已存在，未覆盖：packages/${name}`, { cause: error });
    }
    throw error;
  }
  await mkdir(join(directory, 'src'));

  const manifest = {
    name,
    version: '0.1.0',
    private: true,
    description: 'DSH Cordis plugin',
    type: 'module',
    license: 'UNLICENSED',
    main: './lib/index.js',
    types: './lib/index.d.ts',
    exports: {
      '.': { types: './lib/index.d.ts', import: './lib/index.js' },
    },
    files: ['lib', 'README.md'],
    engines: { node: '>=24.9.0' },
    scripts: {
      build: 'vite build --config ../../vite.config.ts && tsc -p tsconfig.build.json',
      typecheck: 'tsc -p tsconfig.json --noEmit',
      test: `vitest run --root ../.. --config vitest.config.ts packages/${name} --passWithNoTests`,
      'test:watch': `vitest --root ../.. --config vitest.config.ts packages/${name}`,
      prepack: 'pnpm build',
    },
    peerDependencies: { '@deepseek-ai/cordis': '>=4 <5' },
    devDependencies: {
      '@deepseek-ai/cordis': 'catalog:',
      '@types/node': 'catalog:',
      typescript: 'catalog:',
      vite: 'catalog:',
      vitest: 'catalog:',
    },
  };
  const tsconfig = {
    extends: '../../tsconfig.base.json',
    compilerOptions: { noEmit: true },
    include: ['src/**/*.ts', 'tests/**/*.ts'],
  };
  const buildTsconfig = {
    extends: './tsconfig.json',
    compilerOptions: {
      rootDir: 'src',
      outDir: 'lib',
      noEmit: false,
      emitDeclarationOnly: true,
    },
    include: ['src/**/*.ts'],
  };
  const source = `import type { Context } from '@deepseek-ai/cordis';

export const name = '${name}';

/** DSH 加载插件时调用；在此注册服务、事件或其他插件能力。 */
export function apply(ctx: Context): void {
  ctx.logger.debug('${name} loaded');
}
`;
  const readme = `# ${name}

DSH Cordis 插件。请补充插件功能、配置、DSH 兼容版本和使用示例。

## 开发

在仓库根目录执行：

\`\`\`sh
pnpm install
pnpm --filter ${name} typecheck
pnpm --filter ${name} test
pnpm --filter ${name} build
pnpm --filter ${name} pack --out /tmp/${name}.tgz
\`\`\`

安装到 DSH Web profile：

\`\`\`sh
dsh plugin --profile web add /tmp/${name}.tgz
\`\`\`

构建使用仓库统一的 Vite 8 / Rolldown 配置，TypeScript 单独生成类型声明。
测试放在 \`tests/*.test.ts\`，由 Vitest 执行；新骨架没有业务测试。

本包默认设为 private，正式发布前明确许可证并调整发布配置。
`;

  for (const [path, content] of [
    ['package.json', JSON.stringify(manifest, null, 2) + '\n'],
    ['tsconfig.json', JSON.stringify(tsconfig, null, 2) + '\n'],
    ['tsconfig.build.json', JSON.stringify(buildTsconfig, null, 2) + '\n'],
    ['src/index.ts', source],
    ['README.md', readme],
  ]) {
    const formatted = await format(content, {
      filepath: path,
      ...prettierConfig,
    });
    await writeFile(join(directory, path), formatted);
  }
  console.log(`已创建 packages/${name}。执行 pnpm install，再运行 pnpm check。`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
