import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtures: string[] = [];

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-plugin-generator-'));
  fixtures.push(directory);
  await mkdir(join(directory, 'packages'));
  await mkdir(join(directory, 'scripts'));
  await copyFile(
    join(repository, 'scripts/create-plugin.mjs'),
    join(directory, 'scripts/create-plugin.mjs'),
  );
  await copyFile(join(repository, 'prettier.config.mjs'), join(directory, 'prettier.config.mjs'));
  await symlink(join(repository, 'node_modules'), join(directory, 'node_modules'), 'junction');
  return {
    directory,
    create: (name: string) =>
      execFileSync(process.execPath, [join(directory, 'scripts/create-plugin.mjs'), name], {
        cwd: directory,
        encoding: 'utf8',
        stdio: 'pipe',
      }),
  };
}

afterEach(async () => {
  for (const directory of fixtures.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe('插件生成器', () => {
  it('生成 Vite / Rolldown 构建、独立类型声明和 Vitest 测试入口', async () => {
    const { directory, create } = await fixture();
    create('dsh-example');
    const packageDirectory = join(directory, 'packages/dsh-example');
    const manifest = JSON.parse(await readFile(join(packageDirectory, 'package.json'), 'utf8'));
    expect(manifest.scripts.build).toBe(
      'vite build --config ../../vite.config.ts && tsc -p tsconfig.build.json',
    );
    expect(manifest.scripts.test).toContain('packages/dsh-example');
    expect(manifest.devDependencies).toMatchObject({ vite: 'catalog:', vitest: 'catalog:' });
    expect(manifest.exports['.']).toEqual({
      types: './lib/index.d.ts',
      import: './lib/index.js',
    });
    const declarations = JSON.parse(
      await readFile(join(packageDirectory, 'tsconfig.build.json'), 'utf8'),
    );
    expect(declarations.compilerOptions).toMatchObject({
      emitDeclarationOnly: true,
      noEmit: false,
    });
    expect(await readFile(join(packageDirectory, 'src/index.ts'), 'utf8')).toContain(
      "export const name = 'dsh-example'",
    );
  });

  it('拒绝覆盖已有插件', async () => {
    const { directory, create } = await fixture();
    create('dsh-existing');
    const path = join(directory, 'packages/dsh-existing/package.json');
    const original = await readFile(path, 'utf8');
    expect(() => create('dsh-existing')).toThrow();
    expect(await readFile(path, 'utf8')).toBe(original);
  });

  it('拒绝通过插件名写入 packages 之外的目录', async () => {
    const { create } = await fixture();
    expect(() => create('../outside')).toThrow();
  });
});
