import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'tsdown';
import { expect, it } from 'vitest';

it('emits declarations for reusable recipes without browser libraries in the consumer config', async () => {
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
      join(cwd, 'consumer.mts'),
      `
      import { bench, ms, webgl, webgpu, type Frame } from '@pmndrs/labs'
      export function clear(gl: WebGL2RenderingContext) {
        return webgl(gl, ({ input }: Frame<number>) => gl.clear(input))
      }
      export const dispatch = webgpu.compute(pass => pass.dispatchWorkgroups(1))
      declare const gl: WebGL2RenderingContext
      export const scene = bench.frames('clear', function* () {
        yield { input: () => 1, step: clear(gl) }
      })
      // @ts-expect-error The recipe requires an input factory.
      bench.frames<number>('missing input', function* () { yield { step: clear(gl) } })
      // @ts-expect-error A bare step receives no generated input.
      bench.frames('bare', function* () { yield clear(gl) })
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
      // @ts-expect-error Renderer measurements follow the same input contract.
      bench.gpu<number>('missing input', function* () { yield { step: ({ input }) => ({ renderGpu: ms(input) }) } })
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
        '--declaration',
        '--emitDeclarationOnly',
        '--module',
        'NodeNext',
        '--lib',
        'ES2022',
        'consumer.mts',
      ],
      { cwd, encoding: 'utf8' }
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
