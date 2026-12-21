import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'tsdown';
import { expect, it } from 'vitest';

it('type checks benchmarks without browser libraries in the consumer config', async () => {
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
      import { bench, ms, webgl, webgpu } from '@pmndrs/labs'
      declare const gl: WebGL2RenderingContext
      bench.frames<number>('clear', function* () {
        yield { input: () => 1, step: webgl(gl, ({ input }) => gl.clear(input)) }
      })
      bench.frames<number>('dispatch', function* () {
        yield { input: () => 1, step: webgpu.compute((pass, { input }) => pass.dispatchWorkgroups(input)) }
      })
      bench.frames('draw', function* () {
        yield webgpu.render(() => ({ colorAttachments: [] }), (pass, { frame }) => pass.draw(frame))
      })
      bench('add', () => 1 + 2)
      bench('pop', { batch: true }, function* () {
        yield { input: () => [1], step: ({ input }) => input.pop() }
      })
      bench.frames('simulation', { hz: 'uncapped' }, function* () {
        yield { input: ({ progress }) => progress, step: ({ input }) => ({ distance: input * 2 }) }
      })
      bench.gpu('render', { metric: 'renderGpu' }, function* () {
        yield { input: ({ progress }) => progress, step: ({ input }) => ({ renderGpu: ms(1 + input * 2) }) }
      })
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
