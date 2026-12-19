import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { webkit } from 'playwright-core';
import { afterEach, describe, expect, it } from 'vitest';
import { samplingWarning } from '../src/bench/diagnostics.ts';
import { readNodeDeopts } from '../src/bench/node-deopts.ts';
import { loadResult } from '../src/store.ts';

describe('observed optimization tiers', () => {
  const bun = spawnSync(process.env.LABS_BUN_EXECUTABLE ?? 'bun', ['-p', 'process.execPath'], {
    encoding: 'utf8',
  });
  const chrome = [
    process.env.LABS_CHROME_EXECUTABLE,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ].find((path) => path && existsSync(path));
  const runtimes = [
    {
      runtime: 'node',
      available: true,
      tiers: ['Ignition', 'Sparkplug', 'Maglev', 'TurboFan'],
      extra: {},
    },
    {
      runtime: 'chrome',
      available: !!chrome,
      tiers: ['Ignition', 'Sparkplug', 'Maglev', 'TurboFan'],
      extra: { chrome: { executablePath: chrome } },
    },
    {
      runtime: 'bun',
      available: bun.status === 0,
      tiers: ['LLInt', 'Baseline', 'DFG', 'FTL'],
      extra: { bun: { executablePath: bun.stdout.trim() } },
    },
    {
      runtime: 'webkit',
      available: existsSync(webkit.executablePath()),
      tiers: ['LLInt', 'Baseline', 'DFG', 'FTL'],
      extra: {},
    },
  ];
  let project: string;
  afterEach(() => {
    if (project) rmSync(project, { recursive: true, force: true });
  });

  function run(
    runtime: string,
    extra: object,
    source = `import { bench } from '@pmndrs/labs';
    bench('work', () => { let sum = 0; for (let i = 0; i < 300; i++) sum += Math.sqrt(i); return sum; });`
  ) {
    project = mkdtempSync(join(tmpdir(), 'labs-optimization-'));
    writeFileSync(join(project, 'package.json'), '{"type":"module"}');
    writeFileSync(
      join(project, 'labs.config.ts'),
      `import { defineConfig } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
      export default defineConfig(${JSON.stringify({ benchDir: '.', runtime, blocks: 2, blockTime: 0.02, heap: false, ...extra })});`
    );
    writeFileSync(join(project, 'work.bench.ts'), source);
    const output = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../src/cli/cli.ts', import.meta.url)), '--json', '-n', 'tiers'],
      { cwd: project, encoding: 'utf8', timeout: 60_000 }
    );
    expect(output.status, output.stderr || output.error?.message).toBe(0);
    const stats = loadResult(join(project, '.labs'), 'tiers').files[0].benchmarks[0].runs[0].stats!;
    expect(JSON.parse(output.stdout).benches[0].optimization).toEqual(stats.optimization);
    return stats;
  }

  it.each(runtimes.filter((runtime) => runtime.available))(
    'records time to the observed workload and harness tier on $runtime',
    { timeout: 70_000 },
    ({ runtime, extra, tiers }) => {
      const stats = run(runtime, extra);
      expect(stats.optimization?.mode).toBe('prepared');
      expect(stats.optimization?.natural).toBeUndefined();
      expect(stats.optimization?.benchmark).toHaveLength(2);
      expect(stats.optimization?.workload).toHaveLength(2);
      expect(stats.optimization?.harness).toHaveLength(2);
      if (runtime === 'node' || runtime === 'chrome') {
        expect(stats.optimization?.target).toBe('TurboFan');
        expect(stats.optimization!.benchmark!.map((sample) => sample?.tier)).toEqual([
          'TurboFan',
          'TurboFan',
        ]);
        expect(stats.optimization!.benchmarkEnd).toEqual(['TurboFan', 'TurboFan']);
      }
      for (const sample of stats.optimization!.workload) {
        expect(sample?.tier).toBeTruthy();
        expect(sample?.time).toBeGreaterThanOrEqual(0);
      }
      for (const sample of stats.optimization!.harness!) {
        if (sample) {
          expect(tiers).toContain(sample.tier);
          expect(sample.time).toBeGreaterThan(0);
        } else expect(['node', 'chrome']).toContain(runtime);
      }
    }
  );

  it.each([true, false])('bounds self-timed preparation with warmup enabled %s', (enabled) => {
    const output = spawnSync(
      process.execPath,
      [
        '--allow-natives-syntax',
        '--input-type=module',
        '--eval',
        `import { measure } from ${JSON.stringify(new URL('../src/bench/lib/measure.ts', import.meta.url).href)};
      let clock = 0, calls = 0;
      async function work() {
        clock += calls === 0 ? 1e6 : 150e6;
        calls++;
        return 150e6;
      }
      const stats = await measure(function* () { yield { time: work }; }, {
        batch: false, heap: false, min_samples: 1, max_samples: 1, min_cpu_time: 0,
        warmup_time: ${enabled ? 100e6 : 0}, warmup_samples: ${enabled ? 1 : 0},
        warmup_window: 1, warmup_settle: 0,
        now: () => clock, gc: false,
      });
      console.log(JSON.stringify({ warmupCalls: calls - stats.ticks, samples: stats.samples }));`,
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    expect(output.status, output.stderr || output.error?.message).toBe(0);
    expect(JSON.parse(output.stdout)).toEqual({
      warmupCalls: enabled ? 2 : 1,
      samples: [150e6],
    });
  });

  it.each([true, false])('settles self-timed results after compilation when stable=%s', (stable) => {
    const output = spawnSync(
      process.execPath,
      [
        '--allow-natives-syntax',
        '--input-type=module',
        '--eval',
        `import { measure } from ${JSON.stringify(new URL('../src/bench/lib/measure.ts', import.meta.url).href)};
      let clock = 0, calls = 0;
      const stats = await measure(function* () {
        yield { time: async () => {
          clock += 100000;
          calls++;
          return ${stable ? 'clock < 50e6 ? 300000 : 100000' : '100000 * 1.02 ** calls'};
        } };
      }, {
        now: () => clock, gc: false, heap: false,
        warmup_settle: 50e6, warmup_time: 100e6,
        min_samples: 10, max_samples: 10, min_cpu_time: 0,
      });
      console.log(JSON.stringify({ preparedAt: clock - stats.ticks * 100000, stats }));`,
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    expect(output.status, output.stderr || output.error?.message).toBe(0);
    const { preparedAt, stats } = JSON.parse(output.stdout);
    expect(stats.optimization.target).toBe('TurboFan');
    expect(stats.optimization.benchmark[0].tier).toBe('TurboFan');
    if (stable) {
      expect(preparedAt).toBeGreaterThanOrEqual(50e6);
      expect(preparedAt).toBeLessThan(100e6);
      expect(stats.samples).toEqual(Array(10).fill(100000));
      expect(stats.unsettled).toBeUndefined();
    } else {
      expect(preparedAt).toBe(100e6);
      expect(stats.samples).toHaveLength(10);
      expect(stats.unsettled).toBe(true);
    }
  });

  it('pairs self-timed preparation calls with parameter setup and cleanup', () => {
    const output = spawnSync(
      process.execPath,
      [
        '--allow-natives-syntax',
        '--input-type=module',
        '--eval',
        `import { measure } from ${JSON.stringify(new URL('../src/bench/lib/measure.ts', import.meta.url).href)};
      let clock = 0, inputs = 0, calls = 0, cleanups = 0, pending = false;
      const stats = await measure(function* () {
        yield {
          time: async (input) => {
            if (pending || input !== calls + 1) throw new Error('unpaired setup or cleanup');
            pending = true;
            calls++;
            clock += 1e6;
            return 1e6;
          },
          0: async () => ++inputs,
          after: async () => { pending = false; cleanups++; },
        };
      }, { now: () => clock, gc: false, heap: false, min_samples: 3, max_samples: 3, min_cpu_time: 0 });
      console.log(JSON.stringify({ inputs, calls, cleanups, samples: stats.samples }));`,
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    expect(output.status, output.stderr || output.error?.message).toBe(0);
    const result = JSON.parse(output.stdout);
    expect(result.inputs).toBe(result.calls);
    expect(result.cleanups).toBe(result.calls);
    expect(result.samples).toEqual(Array(3).fill(1e6));
  });

  it('keeps the measured tier and timing when the workload forbids optimization', () => {
    const stats = run(
      'node',
      {},
      `import { bench } from '@pmndrs/labs';
      function work() { let sum = 0; for (let i = 0; i < 300; i++) sum += Math.sqrt(i); return sum; }
      new Function('fn','%NeverOptimizeFunction(fn)')(work);
      bench('work', work);`
    );
    expect(stats.optimization?.target).toBe('TurboFan');
    expect(
      stats.optimization!.workload.every((s) => s && ['Ignition', 'Sparkplug'].includes(s.tier))
    ).toBe(true);
    expect(samplingWarning(stats)?.problem).toBe('target-not-reached');
    expect(stats.samples.length).toBeGreaterThan(0);
  });

  it('keeps the sampling loop optimized when the clock outgrows 32 bits', { timeout: 70_000 }, () => {
    // Whole nanoseconds since the process started stop fitting in 32 bits
    // after 2.147 seconds, which each of these blocks samples across.
    const stats = run('node', { blockTime: 2.3 });
    expect(stats.optimization!.deoptimized).toEqual([false, false]);
  });

  it('does not blame the sampling loop for closing its own deopt window', { timeout: 70_000 }, () => {
    run(
      'node',
      {},
      `import { bench } from '@pmndrs/labs';
      bench('sweep $n', function* (state) { const n = state.get('n'); yield () => n * 2; }).args('n', [1, 2]);`
    );
    for (const { stats } of loadResult(join(project, '.labs'), 'tiers').files[0].benchmarks[0].runs)
      expect(stats!.optimization!.deoptimized).toEqual([false, false]);
  });

  it('keeps the batched sampling loop optimized across a collection', () => {
    project = mkdtempSync(join(tmpdir(), 'labs-sampling-gc-'));
    const output = spawnSync(
      process.execPath,
      [
        '--allow-natives-syntax',
        '--expose-gc',
        '--no-concurrent-recompilation',
        '--log-code',
        '--log-deopt',
        '--no-log-source-code',
        '--logfile=case-code.log',
        '--redirect-code-traces',
        '--redirect-code-traces-to=trace.txt',
        '--input-type=module',
        '--eval',
        `import { measure } from ${JSON.stringify(new URL('../src/bench/lib/measure.ts', import.meta.url).href)};
      import { markNodeDeopts } from ${JSON.stringify(new URL('../src/bench/node-deopts.ts', import.meta.url).href)};
      let recording = false, calls = 0;
      function collect() { if (recording && ++calls === 40) globalThis.gc(); }
      %NeverOptimizeFunction(collect);
      function work() { collect(); return 42; }
      const watch = markNodeDeopts();
      const stats = await measure(work, {
        batch: true, batch_samples: 4, heap: false, min_samples: 64, max_samples: 64, min_cpu_time: 0,
        $deopts(functions) {
          const marks = watch(functions);
          return { ...marks, start() { marks.start(); recording = true; } };
        },
      });
      console.log(JSON.stringify({ calls, window: stats.optimization.window }));`,
      ],
      { cwd: project, encoding: 'utf8', timeout: 30_000 }
    );
    expect(output.status, output.stderr).toBe(0);
    const { calls, window } = JSON.parse(output.stdout);
    expect(calls).toBe(256);
    expect(readNodeDeopts(project)(window)).toBe(false);
  });

  it.each(['during', 'after', 'unrelated'])('attributes a recovered deopt %s sampling', (phase) => {
    project = mkdtempSync(join(tmpdir(), 'labs-deopt-test-'));
    const output = spawnSync(
      process.execPath,
      [
        '--allow-natives-syntax',
        '--no-concurrent-recompilation',
        '--log-code',
        '--no-log-source-code',
        '--log-deopt',
        '--logfile=' + join(project, 'code.log'),
        '--redirect-code-traces',
        '--redirect-code-traces-to=' + join(project, 'trace.txt'),
        '--input-type=module',
        '--eval',
        `import { measure } from ${JSON.stringify(new URL('../src/bench/lib/measure.ts', import.meta.url).href)};
      import { markNodeDeopts } from ${JSON.stringify(new URL('../src/bench/node-deopts.ts', import.meta.url).href)};
      let input = { n: 1 }, other = { n: 1 }, count = 0, timed = false;
      function work() { return input.n + 1; }
      function helper() { return other.n + 1; }
      %PrepareFunctionForOptimization(helper); helper(); helper(); %OptimizeFunctionOnNextCall(helper); helper();
      const watch = markNodeDeopts();
      const stats = await measure(work, { $deopts: (functions) => {
        const marks = watch(functions);
        return { ...marks, start() { timed = true; marks.start(); } };
      },
        batch: false, min_samples: 8, max_samples: 8, min_cpu_time: 0,
        gc: false, heap: false,
        after: () => {
          if (!timed) return;
          count++;
          if (count === 2 && '${phase}' === 'during') input = { z: 0, n: 1 };
          if (count === 3 && '${phase}' === 'during') {
            %PrepareFunctionForOptimization(work);
            %OptimizeFunctionOnNextCall(work);
          }
          if (count === 2 && '${phase}' === 'unrelated') { other = { z: 0, n: 1 }; helper(); }
          if (count === 8 && '${phase}' === 'after') { input = { z: 0, n: 1 }; work(); }
        },
      });
      console.log(JSON.stringify(stats.optimization));`,
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    expect(output.status, output.stderr).toBe(0);
    const measured = JSON.parse(output.stdout);
    expect(measured.benchmark[0].tier).toBe('TurboFan');
    expect(measured.benchmarkEnd).toEqual(['TurboFan']);
    expect(readNodeDeopts(project)(measured.window)).toBe(phase === 'during' ? 'workload' : false);
  });

  it.each(['sampling', 'after', 'heap'])(
    'captures the end tier at the last timed sample when promotion happens in %s',
    (phase) => {
      const output = spawnSync(
        process.execPath,
        [
          '--allow-natives-syntax',
          '--no-concurrent-recompilation',
          '--minimum-invocations-before-optimization=1000000',
          '--input-type=module',
          '--eval',
          `import { measure } from ${JSON.stringify(new URL('../src/bench/lib/measure.ts', import.meta.url).href)};
      function work() { return 42; }
      %PrepareFunctionForOptimization(work);
      let recording = false, calls = 0, requested = false;
      function promote() {
        if (!requested) { requested = true; %OptimizeFunctionOnNextCall(work); }
      }
      const stats = await measure(work, {
        batch: false, warmup_time: 0, min_samples: 8, max_samples: 8, min_cpu_time: 0,
        gc: () => { recording = true; },
        $consume: () => { if (recording && ++calls === 2 && '${phase}' === 'sampling') promote(); },
        after: async () => {
          if ('${phase}' === 'after' && calls === 8) { await 0; promote(); work(); }
        },
        heap: () => { if ('${phase}' === 'heap') promote(); return 0; },
      });
      console.log(JSON.stringify({ start: stats.optimization.benchmark[0].tier,
        end: stats.optimization.benchmarkEnd[0], afterHeap: %ActiveTierIsTurbofan(work) }));`,
        ],
        { encoding: 'utf8', timeout: 30_000 }
      );
      expect(output.status, output.stderr).toBe(0);
      const result = JSON.parse(output.stdout);
      expect(result.start).not.toBe('TurboFan');
      expect(result.afterHeap).toBe(true);
      if (phase === 'sampling') expect(result.end).toBe('TurboFan');
      else expect(result.end).not.toBe('TurboFan');
    }
  );

  it.each([false, true])(
    'records prepared work after warming the sampling path with batching %s',
    (batch) => {
      const output = spawnSync(
        process.execPath,
        [
          '--allow-natives-syntax',
          '--no-use-osr',
          '--invocation-count-for-maglev=1000000',
          '--invocation-count-for-turbofan=1000000',
          '--input-type=module',
          '--eval',
          `import { measure } from ${JSON.stringify(new URL('../src/bench/lib/measure.ts', import.meta.url).href)};
      let recording = false, actual;
      function work() {
        if (recording && actual === undefined) actual = %CurrentFrameIsTurbofan();
        let sum = 0; for (let i = 0; i < 300; i++) sum += Math.sqrt(i); return sum;
      }
      const stats = await measure(work, {
        batch: ${batch}, batch_samples: 1024, min_samples: 2, max_samples: 2, min_cpu_time: 0,
        warmup_settle: 50e6, warmup_time: 200e6,
        heap: false, gc: false, $deopts: () => ({ start() { recording = true; }, finish() {}, observed() {} }),
      });
      console.log(JSON.stringify({ actual, warmup: stats.warmup, optimization: stats.optimization, samples: stats.samples.length }));`,
        ],
        { encoding: 'utf8', timeout: 30_000 }
      );
      expect(output.status, output.stderr || output.error?.message).toBe(0);
      const result = JSON.parse(output.stdout);
      expect(result.actual).toBe(true);
      expect(result.samples).toBe(2);
      expect(result.optimization.benchmark[0].time).toBeGreaterThanOrEqual(50e6);
      expect(result.optimization.natural).toBeUndefined();
      expect(result.optimization.benchmark[0].tier).toBe('TurboFan');
      expect(result.optimization.benchmarkEnd).toEqual(['TurboFan']);
    }
  );

  it('keeps one slow call after compilation from switching the pilot to single calls', () => {
    const output = spawnSync(
      process.execPath,
      [
        '--allow-natives-syntax',
        '--input-type=module',
        '--eval',
        `import { measure } from ${JSON.stringify(new URL('../src/bench/lib/measure.ts', import.meta.url).href)};
      let clock = 0, compiled = 0;
      function work() { clock += %CurrentFrameIsTurbofan() && ++compiled === 2 ? 90_000 : 40_000; }
      const stats = await measure(work, {
        now: () => clock, batch_threshold: 65_536, gc: false, heap: false,
        min_samples: 4, max_samples: 4, min_cpu_time: 0,
      });
      console.log(JSON.stringify({ batch: stats.plan.batch, samples: stats.samples }));`,
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    expect(output.status, output.stderr).toBe(0);
    expect(JSON.parse(output.stdout)).toEqual({ batch: true, samples: Array(4).fill(40_000) });
  });

  it('warms hot nested work even when both entries already report TurboFan', () => {
    const output = spawnSync(
      process.execPath,
      [
        '--allow-natives-syntax',
        '--input-type=module',
        '--eval',
        `import { measure } from ${JSON.stringify(new URL('../src/bench/lib/measure.ts', import.meta.url).href)};
      let clock = 0;
      function nested() { clock += clock < 280e6 ? 38_000 : 11_000; }
      %NeverOptimizeFunction(nested);
      function work() { nested(); }
      const stats = await measure(work, {
        batch: true, now: () => clock, gc: false, heap: false,
        min_samples: 20, min_cpu_time: 0,
      });
      console.log(JSON.stringify({ samples: stats.samples, optimization: stats.optimization, warmup: stats.warmup }));`,
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    expect(output.status, output.stderr).toBe(0);
    const result = JSON.parse(output.stdout);
    expect(result.optimization.benchmark[0].tier).toBe('TurboFan');
    expect(result.optimization.benchmarkEnd).toEqual(['TurboFan']);
    expect(result.warmup.time).toBeGreaterThanOrEqual(280e6);
    expect(result.samples).toEqual(Array(20).fill(11_000));
  });

  it('warms unbatched calls past a slow plateau even with a TurboFan entry', () => {
    const output = spawnSync(
      process.execPath,
      [
        '--allow-natives-syntax',
        '--input-type=module',
        '--eval',
        `import { measure } from ${JSON.stringify(new URL('../src/bench/lib/measure.ts', import.meta.url).href)};
      let clock = 0;
      function work() { clock += clock < 40e6 ? 140_000 : 70_000; }
      const stats = await measure(work, {
        batch: false, now: () => clock, gc: false, heap: false,
        min_samples: 8, max_samples: 8, min_cpu_time: 0,
      });
      console.log(JSON.stringify({ samples: stats.samples, tier: stats.optimization.benchmark[0].tier }));`,
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    expect(output.status, output.stderr).toBe(0);
    expect(JSON.parse(output.stdout)).toEqual({ samples: Array(8).fill(70_000), tier: 'TurboFan' });
  });

  it('recovers a prepared workload that loses its tier during unbatched warmup', () => {
    const output = spawnSync(
      process.execPath,
      [
        '--allow-natives-syntax',
        '--no-concurrent-recompilation',
        '--input-type=module',
        '--eval',
        `import { measure } from ${JSON.stringify(new URL('../src/bench/lib/measure.ts', import.meta.url).href)};
      let clock = 0, dropped = false;
      function work() { clock += 100_000; }
      function now() {
        if (!dropped && clock >= 40e6 && %ActiveTierIsTurbofan(work)) {
          %DeoptimizeFunction(work);
          dropped = true;
        }
        return clock;
      }
      const stats = await measure(work, {
        batch: false, now, gc: false, heap: false, min_samples: 8, max_samples: 8, min_cpu_time: 0,
      });
      console.log(JSON.stringify({ dropped, tier: stats.optimization.benchmark[0].tier }));`,
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    expect(output.status, output.stderr).toBe(0);
    expect(JSON.parse(output.stdout)).toEqual({ dropped: true, tier: 'TurboFan' });
  });

  it('warms a workload with per-call hooks before requesting TurboFan', () => {
    const output = spawnSync(
      process.execPath,
      [
        '--allow-natives-syntax',
        '--invocation-count-for-turbofan=1000000',
        '--input-type=module',
        '--eval',
        `import { measure } from ${JSON.stringify(new URL('../src/bench/lib/measure.ts', import.meta.url).href)};
      let clock = 0, firstOptimized;
      function work() { clock += 1e6; }
      const stats = await measure(work, {
        before() { if (firstOptimized === undefined && %ActiveTierIsTurbofan(work)) firstOptimized = clock; },
        now: () => clock, gc: false, heap: false, warmup_time: 100e6,
        min_samples: 4, max_samples: 4, min_cpu_time: 0,
      });
      console.log(JSON.stringify({ firstOptimized, tier: stats.optimization.benchmark[0].tier,
        samples: stats.samples }));`,
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    expect(output.status, output.stderr).toBe(0);
    const result = JSON.parse(output.stdout);
    expect(result.firstOptimized).toBeGreaterThanOrEqual(80e6);
    expect(result.firstOptimized).toBeLessThan(100e6);
    expect(result.tier).toBe('TurboFan');
    expect(result.samples).toEqual(Array(4).fill(1e6));
  });

  it.skipIf(bun.status !== 0)('matches the executing unbatched JSC benchmark', () => {
    const output = spawnSync(
      bun.stdout.trim(),
      [
        '--eval',
        `import { measure } from ${JSON.stringify(new URL('../src/bench/lib/measure.ts', import.meta.url).href)};
        let actual;
        function work() {
          actual = $vm.ftlTrue() ? 'FTL' : $vm.dfgTrue() ? 'DFG'
            : $vm.baselineJITTrue() ? 'Baseline' : 'LLInt';
          let sum = 0; for (let i = 0; i < 300; i++) sum += Math.sqrt(i); return sum;
        }
        const stats = await measure(work, {
          batch: false, min_samples: 1, max_samples: 1, min_cpu_time: 0,
          heap: false, gc: () => { actual = undefined; Bun.gc(true); },
        });
        console.log(JSON.stringify({ actual, reported: stats.optimization.benchmark[0] }));`,
      ],
      {
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, BUN_JSC_useDollarVM: '1', BUN_JSC_useConcurrentJIT: 'false' },
      }
    );
    expect(output.status, output.stderr || output.error?.message).toBe(0);
    const result = JSON.parse(output.stdout);
    expect(result.reported?.tier).toBe(result.actual);
  });

  it('reports a lower V8 tier when optimizing compilers are disabled', () => {
    const stats = run('node', {
      nodeFlags: ['--allow-natives-syntax', '--expose-gc', '--no-turbofan', '--no-maglev'],
    });
    expect(stats.optimization!.harness).toHaveLength(2);
    for (const sample of stats.optimization!.harness!) {
      expect(sample?.tier).not.toBe('TurboFan');
      if (sample) expect(sample.time).toBeGreaterThanOrEqual(0);
    }
    expect(stats.optimization?.target).toBeUndefined();
    expect(stats.warmup?.time).toBeGreaterThan(0);
  });

  it.each(
    runtimes.filter(({ runtime, available }) => available && ['node', 'bun'].includes(runtime))
  )(
    'observes the sampling body for an async workload on $runtime',
    { timeout: 70_000 },
    ({ runtime, extra, tiers }) => {
      const stats = run(
        runtime,
        extra,
        `import { bench } from '@pmndrs/labs';
        bench('work', async () => { await 0; let sum = 0; for (let i = 0; i < 300; i++) sum += Math.sqrt(i); return sum; });`
      );
      if (runtime === 'bun' || runtime === 'webkit') {
        for (const sample of stats.optimization!.harness!) {
          expect(['LLInt', 'Baseline', 'DFG', 'FTL']).toContain(sample?.tier);
          expect(sample?.time).toBeGreaterThanOrEqual(0);
        }
        expect(stats.optimization!.workload).toEqual([null, null]);
      } else {
        for (const sample of stats.optimization!.harness!)
          if (sample) expect(tiers).toContain(sample.tier);
        for (const sample of stats.optimization!.workload) expect(sample?.tier).toBeTruthy();
      }
    }
  );

  it.skipIf(bun.status !== 0)(
    'matches the actual async sampling frame rather than its wrapper',
    () => {
      const output = spawnSync(
        bun.stdout.trim(),
        [
          '--eval',
          `import { measure } from ${JSON.stringify(new URL('../src/bench/lib/measure.ts', import.meta.url).href)};
        const recording = new Uint8Array(1);
        let actual;
        function now() {
          if (recording[0] && !actual) {
            const frame = $vm.codeBlockFor($vm.codeBlockForFrame(1));
            if (frame?.startsWith('anonymous#')) actual = frame.match(/, (FTL|DFG|Baseline|LLInt)FunctionCall,/)?.[1];
          }
          return Bun.nanoseconds();
        }
        $vm.noInline(now);
        globalThis.__LABS_GC_OBSERVER = () => ({ start() { recording[0] = 1; }, finish() {}, cancel() {} });
        const stats = await measure(async () => { await 0; let sum = 0; for (let i = 0; i < 300; i++) sum += Math.sqrt(i); return sum; }, {
          now, sample_gc: true, heap: false,
          batch: true, batch_samples: 2048, min_cpu_time: 0.02e9,
        });
        console.log(JSON.stringify({ actual, reported: stats.optimization.harness[0] }));`,
        ],
        {
          encoding: 'utf8',
          timeout: 30_000,
          env: { ...process.env, BUN_JSC_useDollarVM: '1' },
        }
      );
      expect(output.status, output.stderr || output.error?.message).toBe(0);
      const result = JSON.parse(output.stdout);
      expect(result.actual).toBeTruthy();
      expect(result.reported.tier).toBe(result.actual);
    }
  );

  it.each(runtimes.filter(({ available, runtime }) => available && runtime === 'bun'))(
    'observes the sampling body for a parameterized workload on $runtime',
    { timeout: 70_000 },
    ({ runtime, extra }) => {
      const stats = run(
        runtime,
        extra,
        `import { bench } from '@pmndrs/labs';
        bench('work', function* () { yield { 0: () => 300, bench: (n) => { let sum = 0; for (let i = 0; i < n; i++) sum += Math.sqrt(i); return sum; } }; });`
      );
      for (const sample of stats.optimization!.harness!)
        expect(['LLInt', 'Baseline', 'DFG', 'FTL']).toContain(sample?.tier);
      for (const sample of stats.optimization!.workload) expect(sample?.tier).toBeTruthy();
    }
  );

  it.skipIf(bun.status !== 0).each([
    { batch: false, enabled: true },
    { batch: false, enabled: false },
    { batch: true, enabled: true },
    { batch: true, enabled: false },
    { batch: true, enabled: true, budget: 2e6 },
  ])(
    'observes the executing JSC tier with batch=$batch, FTL=$enabled and warmup_time=$budget',
    ({ batch, enabled, budget }) => {
      const samples = batch ? 512 : 3;
      const output = spawnSync(
        bun.stdout.trim(),
        [
          '--eval',
          `import { measure } from ${JSON.stringify(new URL('../src/bench/lib/measure.ts', import.meta.url).href)};
        let clock = 0, recording = false, firstTier, lastTier;
        function work() {
          clock += 10_000;
          return $vm.ftlTrue() ? 'FTL' : $vm.dfgTrue() ? 'DFG' : 'cold';
        }
        let before = work();
        for (let i = 0; i < 100_000 && before !== 'DFG'; i++) before = work();
        const stats = await measure(work, {
          batch: ${batch}, batch_samples: 16, gc: false, heap: false, now: () => clock,
          min_samples: ${samples}, max_samples: ${samples}, min_cpu_time: 0, warmup_time: ${budget},
          $consume(tier) { if (recording) { firstTier ??= tier; lastTier = tier; } },
          $deopts: () => ({ start() { recording = true; }, finish() { recording = false; }, observed() {} }),
        });
        console.log(JSON.stringify({ supported: $vm.useFTLJIT?.(), before, firstTier, lastTier,
          reported: stats.optimization.benchmark[0], end: stats.optimization.benchmarkEnd[0],
          samples: stats.samples.length }));`,
        ],
        {
          encoding: 'utf8',
          timeout: 30_000,
          env: {
            ...process.env,
            BUN_JSC_useDollarVM: '1',
            BUN_JSC_useConcurrentJIT: 'false',
            BUN_JSC_useFTLJIT: String(enabled),
            BUN_JSC_thresholdForFTLOptimizeAfterWarmUp: '20000',
          },
        }
      );
      expect(output.status, output.stderr).toBe(0);
      const result = JSON.parse(output.stdout);
      expect(result.before).toBe('DFG');
      expect(result.firstTier).toBe(result.supported && !budget ? 'FTL' : 'DFG');
      expect(result.reported.tier).toBe(result.firstTier);
      expect(result.end).toBe(result.lastTier);
      expect(result.samples).toBe(samples);
      if (!result.supported && !budget) expect(result.reported.time).toBeLessThan(150e6);
    }
  );

  it.skipIf(bun.status !== 0)('respects disabled FTL in Bun', () => {
    const stats = run('bun', {
      bun: { executablePath: bun.stdout.trim(), env: { BUN_JSC_useFTLJIT: 'false' } },
    });
    expect(stats.optimization!.harness).toHaveLength(2);
    for (const sample of stats.optimization!.harness!)
      expect(['LLInt', 'Baseline', 'DFG']).toContain(sample?.tier);
  });

  it('keeps unavailable tiers distinct from successful optimization', () => {
    const stats = run('node', { nodeFlags: ['--expose-gc'] });
    expect(stats.optimization).toEqual({
      mode: 'prepared',
      benchmark: [null, null],
      benchmarkEnd: [null, null],
      workload: [null, null],
      harness: [null, null],
    });
  });

  it.each(
    runtimes
      .filter(({ available, runtime }) => available && (runtime === 'node' || runtime === 'bun'))
      .flatMap((runtime) =>
        ['Math.random', 'Math.sqrt.bind(null, 2)', 'new Proxy(() => 42, {})'].map((callable) => ({
          ...runtime,
          callable,
        }))
      )
  )(
    'runs $callable without passing native or wrapped functions to $runtime tier queries',
    ({ runtime, extra, callable, tiers }) => {
      const stats = run(
        runtime,
        extra,
        `import { bench } from '@pmndrs/labs'; bench('work', ${callable});`
      );
      expect(stats.optimization!.workload).toEqual([null, null]);
      expect(stats.optimization!.benchmark).toEqual([null, null]);
      for (const sample of stats.optimization!.harness!)
        if (sample) expect(tiers).toContain(sample.tier);
    }
  );
});
