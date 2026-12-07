import { readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// pnpm 在各插件目录执行构建；依赖列表取自该插件的 package.json。
const directory = process.cwd();
const manifest = JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};
const externalPackages = Object.keys({
  ...manifest.dependencies,
  ...manifest.optionalDependencies,
  ...manifest.peerDependencies,
});

export default defineConfig({
  build: {
    target: 'node24',
    outDir: resolve(directory, 'lib'),
    emptyOutDir: true,
    sourcemap: true,
    minify: false,
    lib: {
      entry: resolve(directory, 'src/index.ts'),
      formats: ['es'],
      fileName: () => 'index.js',
    },
    rolldownOptions: {
      platform: 'node',
      external: (id) =>
        isBuiltin(id) || externalPackages.some((name) => id === name || id.startsWith(`${name}/`)),
    },
  },
});
