import { resolve } from 'node:path';
import { defineConfig, mergeConfig } from 'vite';
import base from '../../vite.config.ts';

export default mergeConfig(
  base,
  defineConfig({
    build: {
      lib: {
        entry: {
          index: resolve('src/index.ts'),
          'worker-identity': resolve('src/worker-identity.ts'),
        },
        fileName: (_format, name) => `${name}.js`,
      },
    },
  }),
);
