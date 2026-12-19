import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'tsdown';
import { expect, it } from 'vitest';

it('type checks CPU benchmarks without browser libraries in the consumer config', async () => {
  const root = join(import.meta.dirname, '..');
  const cwd = mkdtempSync(join(tmpdir(), 'labs-consumer-'));
  try {
    const pkg = join(cwd, 'node_modules/@pmndrs/labs');
    await build({
      config: join(root, '.config/build.config.ts'),
      outDir: join(pkg, 'dist'),
      logLevel: 'silent',
    });
    copyFileSync(join(root, 'package.json'), join(pkg, 'package.json'));
    writeFileSync(
      join(cwd, 'cpu.mts'),
      `
      import { bench } from '@pmndrs/labs'
      bench('add', () => 1 + 2)
      bench.frames('simulation', function* () { yield () => {} }).hz('uncapped')
    `
    );
    const result = spawnSync(
      process.execPath,
      [
        join(root, 'node_modules/typescript/bin/tsc'),
        '--strict',
        '--noEmit',
        '--module',
        'NodeNext',
        '--lib',
        'ES2022',
        'cpu.mts',
      ],
      { cwd, encoding: 'utf8' }
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
