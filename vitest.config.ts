import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'packages/*/tests/**/*.test.{ts,js,mjs}'],
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.{ts,js,mjs}'],
      reporter: ['text', 'html', 'lcov'],
    },
  },
});
