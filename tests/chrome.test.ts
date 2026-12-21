import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'tsdown';
import { afterEach, describe, expect, it } from 'vitest';
import { toSnapshot } from '../src/bench/lib/snapshot.ts';
import { loadResult } from '../src/store.ts';

describe('Chrome benchmarks', () => {
  const executablePath = [
    process.env.LABS_CHROME_EXECUTABLE,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    process.env.PROGRAMFILES &&
      join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'),
  ].find((path) => path && existsSync(path));
  let project: string;

  afterEach(() => {
    if (project) rmSync(project, { recursive: true, force: true });
  });

  function setup(source: string, config: Record<string, unknown> = {}) {
    project = mkdtempSync(join(tmpdir(), 'labs-chrome-'));
    writeFileSync(join(project, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(
      join(project, 'labs.config.ts'),
      `import { defineConfig } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
      export default defineConfig(${JSON.stringify({
        benchDir: '.',
        blockTime: 1e-9,
        minSamples: 2,
        blocks: 2,
        chrome: { executablePath },
        ...config,
      })});`
    );
    writeFileSync(join(project, 'dom.bench.ts'), source);
  }

  function run(...args: string[]) {
    return spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('../src/cli/cli.ts', import.meta.url)),
        '--json',
        '-n',
        'chrome-test',
        ...args,
      ],
      { cwd: project, encoding: 'utf8', timeout: 60_000 }
    );
  }

  it.skipIf(!executablePath)(
    'routes files before import and reports missing capabilities without running setup',
    { timeout: 60_000 },
    () => {
      setup(
        `import { bench } from '@pmndrs/labs';
        const body = document.body;
        bench('layout', { requires: ['browser'] }, () => body.clientWidth);
        bench.frames('render', { requires: ['browser', 'webgl2'], metric: 'gpu' }, function* () {
          throw new Error('unexpected setup');
        });`,
        {
          environments: { '**/dom.bench.ts': 'chrome' },
          chrome: { executablePath, args: ['--disable-webgl'] },
          gc: false,
          heap: false,
        }
      );
      writeFileSync(
        join(project, 'server.bench.ts'),
        `import { bench } from '@pmndrs/labs';
        import { basename } from 'node:path';
        bench('path', { requires: ['node'] }, () => basename(process.execPath));`
      );
      const output = run();
      expect(output.status, output.stderr).toBe(0);
      const { benches, baseline } = JSON.parse(output.stdout);
      expect(benches).toHaveLength(3);
      expect(benches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'layout', runtime: 'chrome', timeNs: expect.any(Object) }),
          expect.objectContaining({ name: 'path', runtime: 'node', timeNs: expect.any(Object) }),
          expect.objectContaining({
            name: 'render',
            runtime: 'chrome',
            status: 'skipped',
            message: expect.stringContaining('WebGL 2'),
            timeNs: null,
          }),
        ])
      );
      expect(baseline).toBe(false);
      const filtered = run('--runtime', 'node', '--no-save');
      expect(filtered.status, filtered.stderr).toBe(0);
      expect(JSON.parse(filtered.stdout).benches).toMatchObject([{ name: 'path', runtime: 'node' }]);
    }
  );

  it.skipIf(!executablePath)(
    'runs filtered DOM benchmarks in isolated blocks and saves plans and snapshots',
    { timeout: 60_000 },
    () => {
      setup(
        `import { assert, bench, group } from '@pmndrs/labs';
        assert.equal(navigator.userAgent, 'labs-flags');
        group('dom @browser', () => {
          bench('polluter', function* () {
            yield () => { document.body.dataset.polluted = 'yes'; return 1; };
          });
          bench('element $text', { args: { text: ['one', 'two'] } }, async function* (state) {
            assert(!document.body.dataset.polluted, 'blocks must have fresh documents');
            assert(globalThis.crossOriginIsolated, 'timers need cross-origin isolation');
            console.error('EXPECTED_DIAGNOSTIC');
            await Promise.reject(new Error('handled rejection')).catch(() => undefined);
            const element = document.createElement('div');
            element.textContent = state.get('text');
            document.body.append(element);
            const text = yield () => element.textContent.toUpperCase();
            assert.equal(text, state.get('text').toUpperCase());
            return { snapshot: { text } };
          });
        });
        bench('filtered @other', () => { throw new Error('tag was not filtered'); });`,
        { chrome: { executablePath, args: ['--user-agent=labs-flags'] } }
      );

      const output = run('--runtime', 'chrome', '@browser');
      expect(output.stderr, output.error?.message).not.toContain('Error:');
      expect(output.status, output.stderr).toBe(0);
      expect(output.stderr).toContain('EXPECTED_DIAGNOSTIC');
      expect(JSON.parse(output.stdout).crashes).toEqual([]);
      expect(JSON.parse(output.stdout).benches).toHaveLength(3);
      const saved = loadResult(join(project, '.labs'), 'chrome-test');
      expect(saved.hardware.runtime).toBe('chrome');
      expect(saved.hardware.cpu).toBeTruthy();
      expect(saved.files[0].context?.version).toMatch(/^\d+\./);
      const trials = saved.files[0].benchmarks;
      expect(trials).toHaveLength(2);
      expect(trials.map((trial) => trial.groupName)).toEqual(['dom', 'dom']);
      for (const trial of trials) {
        for (const run of trial.runs) {
          expect(run.error).toBeUndefined();
          expect(run.stats?.blocks?.medians).toHaveLength(2);
          expect(run.stats?.samples).toHaveLength(run.stats!.plan!.samples * 2);
          expect(run.stats?.plan?.batch).toBe(true);
          expect(run.stats!.plan!.batch_samples).toBeGreaterThan(1);
          expect(run.stats?.gc).toMatchObject({ count: expect.any(Number) });
          expect(run.stats?.gc).not.toHaveProperty('source');
          expect(run.stats?.heap).toMatchObject({ source: 'replay' });
        }
      }
      expect(trials[1].runs.map((run) => run.stats?.snapshot)).toEqual([
        toSnapshot({ text: 'ONE' }),
        toSnapshot({ text: 'TWO' }),
      ]);
    }
  );

  it.skipIf(!executablePath)(
    'replays a separately bundled WebGL recipe with warmup in quick mode',
    { timeout: 60_000 },
    async () => {
      setup(`import { bench } from '@pmndrs/labs';
        import { webgl } from './vendor/recipes.js';
        bench.frames('scene', { warmup: 2, samples: 5 }, function* () {
          const gl = document.createElement('canvas').getContext('webgl2');
          let position = 0;
          function step({ input }) {
            position += input;
            if (gl) {
              gl.clearColor(position / 28, 0, 0, 1);
              gl.clear(gl.COLOR_BUFFER_BIT);
            }
            return { memoryBytes: position };
          }
          yield { input: ({index}) => index + 1, step: gl ? webgl(gl, step) : step };
          return { snapshot: position };
        });
        bench.frames('uncapped', { hz: 'uncapped', warmup: 0, samples: 4 }, function*(){
          yield () => {};
        });`);
      await build({
        config: false,
        entry: { recipes: join(import.meta.dirname, '../src/index.ts') },
        outDir: join(project, 'vendor'),
        platform: 'browser',
        deps: { alwaysBundle: [/.*/] },
        dts: false,
        logLevel: 'silent',
      });
      const output = run('--runtime', 'chrome', '--quick');
      expect(output.status, output.stderr).toBe(0);
      const [{ frames }, uncapped] = JSON.parse(output.stdout).benches;
      expect(frames.loop).toBe('raf');
      expect(frames.native).toBe(true);
      expect(frames.hz).toBe(Math.round(frames.traces[0].idleHz));
      expect(uncapped.frames.loop).toBe('uncapped');
      expect(uncapped.frames.traces[0].idleHz).toBeUndefined();
      expect(frames.traces).toHaveLength(1);
      const [trace] = frames.traces;
      expect(trace.intervalMs).toHaveLength(5);
      expect(trace.workMs).toHaveLength(5);
      expect(trace.memoryBytes).toEqual([6, 10, 15, 21, 28]);
      expect(trace.cpuRate).toBeGreaterThan(0);
      if (trace.gpuMs) {
        expect(trace.gpuMs).toHaveLength(5);
        expect(frames.renderSizes).toEqual([[0, 300, 150]]);
      }
      const saved = loadResult(join(project, '.labs'), 'chrome-test');
      const stats = saved.files[0].benchmarks[0].runs[0].stats!;
      expect(stats.snapshot).toBe(28);
      expect(stats.gc).toMatchObject({ iterations: 5, elapsed: expect.any(Number) });
    }
  );

  it.skipIf(!executablePath)(
    'rejects an unsupported animation rate before setup',
    { timeout: 60_000 },
    () => {
      setup(`import { bench } from '@pmndrs/labs';
      bench.frames('over target', { hz: 10000, warmup: 0, samples: 4 }, function*(){
        throw new Error('setup should not run');
      });`);
      const output = run('--runtime', 'chrome', '--quick');
      expect(output.status, output.stderr).toBe(1);
      const [result] = JSON.parse(output.stdout).benches;
      expect(result).toMatchObject({
        status: 'failed',
        message: expect.stringContaining('10000 Hz target exceeds'),
      });
      expect(result.frames).toBeUndefined();
    }
  );

  it.skipIf(!executablePath)(
    'counts actual sampling GC and measures ArrayBuffer allocations after timing',
    { timeout: 60_000 },
    () => {
      setup(
        `import { bench } from '@pmndrs/labs';
        bench('collections', function* () {
          gc();
          yield () => { gc(); return 1; };
          gc();
        });
        bench('buffer', { batch: false, gc: false }, function* () {
          let buffer = new Uint8Array(0);
          yield () => { buffer = new Uint8Array(65536); };
          return { snapshot: buffer.byteLength };
        });`,
        { runtime: 'chrome', minSamples: 12 }
      );
      const output = run();
      expect(output.status, output.stderr).toBe(0);
      const saved = loadResult(join(project, '.labs'), 'chrome-test');
      const [collections, buffer] = saved.files[0].benchmarks.map((trial) => trial.runs[0].stats!);
      const iterations =
        collections.samples.length * (collections.plan!.batch ? collections.plan!.batch_samples : 1);
      expect(collections.gc).toMatchObject({
        count: iterations,
        major: iterations,
        iterations,
        maxKind: 'major',
      });
      expect((collections.gc as { total: number }).total).toBeGreaterThan(0);
      expect((collections.gc as { timed: number }).timed).toBeCloseTo(
        collections.avg * iterations,
        3
      );
      expect(buffer.gc).toBeUndefined();
      expect(buffer.heap?.p50).toBeGreaterThanOrEqual(65536);
      expect(buffer.heap?.p50).toBeLessThan(66560);
      expect(buffer.snapshot).toBe(65536);
      const report = JSON.parse(output.stdout);
      expect(report.benches[0].gc.source).toBeUndefined();
      expect(report.benches[1].heapBytes.source).toBe('replay');
    }
  );

  it.skipIf(!executablePath)(
    'observes GC with heap disabled and a runtime override',
    { timeout: 60_000 },
    () => {
      setup(
        `import { bench } from '@pmndrs/labs';
        bench('collector', () => { gc(); return 1; });`,
        { runtime: 'node', heap: false, gc: { node: false, chrome: true } }
      );
      const output = run('--runtime', 'chrome');
      expect(output.status, output.stderr).toBe(0);
      const saved = loadResult(join(project, '.labs'), 'chrome-test');
      const stats = saved.files[0].benchmarks[0].runs[0].stats!;
      expect(stats.heap).toBeUndefined();
      const iterations = stats.samples.length * (stats.plan!.batch ? stats.plan!.batch_samples : 1);
      expect(stats.gc).toMatchObject({
        count: iterations,
        major: iterations,
        iterations,
      });
    }
  );

  it.skipIf(!executablePath)('disables GC observation for Chrome', { timeout: 60_000 }, () => {
    setup(
      `import { assert, bench } from '@pmndrs/labs';
        bench('plain', function* () {
          assert(typeof globalThis.__LABS_GC_OBSERVER !== 'function', 'unexpected sampling observation');
          yield () => 1;
        });`,
      { runtime: 'node', heap: false, gc: { node: true, chrome: false } }
    );
    const output = run('--runtime', 'chrome');
    expect(output.status, output.stderr).toBe(0);
    const saved = loadResult(join(project, '.labs'), 'chrome-test');
    const trial = saved.files[0].benchmarks[0];
    expect(trial.gcMode).toBe(false);
    const stats = trial.runs[0].stats!;
    expect(stats.heap).toBeUndefined();
    expect(stats.gc).toBeUndefined();
  });

  it.skipIf(!executablePath)(
    'fails changed diagnostic output while keeping the original timing samples',
    { timeout: 60_000 },
    () => {
      setup(
        `import { bench } from '@pmndrs/labs';
        bench('changed replay', function* () {
          const result = yield () => typeof globalThis.__LABS_GC_OBSERVER === 'function' ? 1 : 2;
          return { snapshot: result };
        });`,
        { runtime: 'chrome' }
      );
      const output = run();
      expect(output.status, output.stderr).toBe(1);
      expect(JSON.parse(output.stdout).benches[0].status).toBe('failed');
      const saved = loadResult(join(project, '.labs'), 'chrome-test');
      const savedRun = saved.files[0].benchmarks[0].runs[0];
      expect(savedRun.stats?.samples.length).toBeGreaterThan(0);
      expect(savedRun.stats?.snapshot).toBe(1);
      expect(savedRun.stats?.gc).toMatchObject({ count: expect.any(Number) });
      expect(savedRun.error).toMatchObject({
        message: 'Chrome diagnostics replay produced different output',
      });
    }
  );

  it.skipIf(!executablePath)(
    'loads module-relative fixtures, images, WASM, and TypeScript workers',
    { timeout: 60_000 },
    () => {
      setup(
        `import { assert, bench } from '@pmndrs/labs';
        import { readFixture } from './assets/helper.ts';
        bench('assets', { gc: false }, async function* () {
          const fixture = await readFixture();
          const imageResponse = await fetch(new URL('./assets/image.svg', import.meta.url));
          assert(imageResponse.ok);
          const { instance } = await WebAssembly.instantiateStreaming(fetch(new URL('./assets/empty.wasm', import.meta.url)));
          assert(instance.exports !== undefined);
          const worker = new Worker(new URL('./assets/worker.ts', import.meta.url), { type: 'module' });
          try {
            const value = await new Promise((resolve, reject) => {
              worker.onmessage = (event) => resolve(event.data);
              worker.onerror = reject;
              worker.postMessage(fixture);
            });
            assert.equal(value, 42);
            yield () => value;
          } finally { worker.terminate(); }
        });`,
        { runtime: 'chrome', heap: false }
      );
      mkdirSync(join(project, 'assets'));
      writeFileSync(
        join(project, 'assets', 'helper.ts'),
        `export async function readFixture(): Promise<number> {
        const literal = "import.meta.url";
        if (literal !== "import.meta.url") throw new Error('string changed');
        const response = await fetch(new URL('./fixture data.json', import.meta.url));
        if (!response.ok) throw new Error('fixture HTTP ' + response.status);
        return (await response.json()).value;
      }`
      );
      writeFileSync(join(project, 'assets', 'fixture data.json'), '{"value":21}');
      writeFileSync(
        join(project, 'assets', 'image.svg'),
        '<svg xmlns="http://www.w3.org/2000/svg"/>'
      );
      writeFileSync(
        join(project, 'assets', 'empty.wasm'),
        new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
      );
      writeFileSync(
        join(project, 'assets', 'worker.ts'),
        `import { twice } from './worker-helper.ts';
        self.onmessage = async (event: MessageEvent<number>) => {
          const response = await fetch(new URL('./fixture data.json', import.meta.url));
          if (!response.ok) throw new Error('worker fixture HTTP ' + response.status);
          self.postMessage(twice(event.data));
        };`
      );
      writeFileSync(
        join(project, 'assets', 'worker-helper.ts'),
        'export const twice = (value: number): number => value * 2;'
      );
      const output = run();
      expect(output.status, output.stderr).toBe(0);
      expect(JSON.parse(output.stdout).benches[0].timeNs).not.toBeNull();
    }
  );

  it.skipIf(!executablePath)(
    'selects Chrome from config and reports a failed correctness check',
    { timeout: 60_000 },
    () => {
      setup(
        `import { assert, bench } from '@pmndrs/labs';
        bench('wrong', function* () {
          const result = yield () => document.createElement('div').tagName;
          assert.equal(result, 'SPAN');
        });
        bench('setup failure', function* () {
          assert(false, 'failed before sampling');
          yield () => 1;
        });
        bench('async teardown', async function* () {
          yield async () => { gc(); return 1; };
          assert(false, 'TEARDOWN_ASSERT');
        });
        bench('good', { gc: false }, () => 42);`,
        { runtime: 'chrome' }
      );
      const output = run();
      expect(output.status, output.stderr).toBe(1);
      expect(JSON.parse(output.stdout).benches[0]).toMatchObject({
        name: 'wrong',
        status: 'failed',
      });
      const saved = loadResult(join(project, '.labs'), 'chrome-test');
      expect(saved.files[0].benchmarks[0].runs[0].error).toMatchObject({ name: 'AssertionError' });
      expect(saved.files[0].benchmarks[1].runs[0].error).toMatchObject({
        name: 'AssertionError',
        message: 'failed before sampling',
      });
      const report = JSON.parse(output.stdout);
      expect(report.crashes).toEqual([]);
      expect(report.benches[2]).toMatchObject({ status: 'failed', message: 'TEARDOWN_ASSERT' });
      expect(report.benches[3].timeNs).not.toBeNull();
    }
  );

  it.skipIf(!executablePath).each([
    {
      name: 'timer error with GC',
      schedule: "setTimeout(() => { throw new Error('ASYNC_FAILURE'); }, 0)",
      gc: true,
    },
    {
      name: 'unhandled rejection without GC',
      schedule: "void Promise.reject(new Error('ASYNC_FAILURE'))",
      gc: false,
    },
  ])(
    'fails an uncaught $name instead of accepting measurements',
    { timeout: 60_000 },
    ({ schedule, gc }) => {
      setup(
        `import { bench } from '@pmndrs/labs';
      bench('background failure', async function* () {
        ${schedule};
        yield async () => { await new Promise(resolve => setTimeout(resolve, 5)); return 42; };
      });`,
        { runtime: 'chrome', heap: false, gc }
      );
      const output = run();
      expect(output.status, output.stderr).toBe(1);
      expect(output.stderr).toContain('ASYNC_FAILURE');
      const report = JSON.parse(output.stdout);
      expect(report.benches).toHaveLength(0);
      expect(report.crashes).toHaveLength(1);
    }
  );

  it.skipIf(!executablePath)(
    'names the module a browser could not load instead of timing out',
    { timeout: 60_000 },
    () => {
      setup(
        `import { bench } from '@pmndrs/labs';
      import { value } from './value.js';
      bench('test', () => value);`,
        { runtime: 'chrome' }
      );
      writeFileSync(join(project, 'value.ts'), 'export const value: number = 1;');
      const output = run();
      expect(output.status, output.stderr).toBe(1);
      expect(output.stderr).toContain('Cannot find module');
      expect(output.stderr).toContain('value.js');
    }
  );

  it('rejects an unsupported runtime before starting workers', () => {
    setup(`import { bench } from '@pmndrs/labs'; bench('test', () => 1);`);
    const output = run('--runtime', 'deno');
    expect(output.status).toBe(1);
    expect(output.stderr).toContain('Invalid runtime "deno"');
  });
});
