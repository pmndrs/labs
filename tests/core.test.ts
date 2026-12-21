import { describe, expect, it } from 'vitest';
import { bench, group } from '../src/index.ts';
import { measure, B, run } from '../src/bench/index.ts';

const fast = { min_cpu_time: 1, min_samples: 12 } as const;

/** Spins for roughly `us` microseconds and returns a value to consume. */
const busy = (us: number) => () => {
  const end = performance.now() + us / 1000;
  let x = 0;
  while (performance.now() < end) x++;
  return x;
};

function expectUsefulStats(stats: any) {
  expect(stats.samples.length).toBeGreaterThan(0);
  // Saved results serialize samples as a sorted JSON array
  expect(Array.isArray(stats.samples)).toBe(true);
  expect(stats.samples).toEqual(stats.samples.toSorted((a: number, b: number) => a - b));
  expect(stats.samples.length).toBe(stats.plan.samples);
  expect(stats.min).toBeLessThanOrEqual(stats.avg);
  expect(stats.avg).toBeLessThanOrEqual(stats.max);
  expect(stats.p75).toBeLessThanOrEqual(stats.p99);
  expect(stats.ticks).toBeGreaterThan(0);
}

describe('measuring work', () => {
  it.each([
    ['a synchronous function', () => () => 1 + 1, 'fn'],
    ['an asynchronous function', () => async () => 1 + 1, 'fn'],
    [
      'a generator benchmark',
      () =>
        function* () {
          yield () => 1 + 1;
        },
      'yield',
    ],
  ])('produces useful statistics for %s', async (_, createBenchmark, expectedKind) => {
    const stats = await measure(createBenchmark() as any, fast);

    expect(stats.kind).toBe(expectedKind);
    expectUsefulStats(stats);
  });

  it('runs generator setup and teardown once around the measured work', async () => {
    let setups = 0;
    let iterations = 0;
    let teardowns = 0;

    const stats = await measure(function* () {
      setups++;
      yield () => iterations++;
      teardowns++;
    }, fast);

    expect(setups).toBe(1);
    expect(iterations).toBeGreaterThan(0);
    expect(teardowns).toBe(1);
    expectUsefulStats(stats);
  });

  it('sizes batches so each sample lasts about a millisecond', async () => {
    const stats = await measure(busy(40), { ...fast, batch: true });

    expect(stats.plan?.batch).toBe(true);
    const sampleNs = stats.plan!.batch_samples * 40_000;
    expect(sampleNs).toBeGreaterThanOrEqual(1e6);
    expect(sampleNs).toBeLessThan(4e6);
    expect(stats.samples.length).toBeGreaterThanOrEqual(12);
  });

  it('resizes the pilot batch when samples are too short for a coarse clock', async () => {
    // Costs 50 ns while the batch is estimated and 5 ns once the sampling loop
    // is warm, as work does when an engine inlines it into that loop
    let calls = 0;
    let elapsed = 0;
    const work = () => {
      elapsed += ++calls > 200_000 ? 5 : 50;
      return elapsed;
    };
    const stats = await measure(work, {
      ...fast,
      now: () => elapsed,
      gc: false,
      batch_floor: 5e5,
    });

    expect(stats.plan?.batch).toBe(true);
    const sampleNs = stats.plan!.batch_samples * 5;
    expect(sampleNs).toBeGreaterThanOrEqual(1e6);
    expect(sampleNs).toBeLessThan(2e6);
    expect(stats.p50).toBeCloseTo(5);
  });

  it('runs at least the sample floor and the time budget', async () => {
    const stats = await measure(busy(100), { min_cpu_time: 20e6, min_samples: 12 });

    expect(stats.plan?.batch).toBe(false);
    expect(stats.plan!.samples).toBeGreaterThanOrEqual(12);
    expect(stats.samples.reduce((total, duration) => total + duration, 0)).toBeGreaterThanOrEqual(
      20e6
    );
  });

  it('preserves large sample floors and frozen plans', async () => {
    for (const fixed of [false, true]) {
      let clock = 0;
      const work = () => {
        clock++;
      };
      const stats = await measure(work, {
        now: () => clock,
        gc: false,
        warmup_samples: 0,
        batch: false,
        min_samples: 2 ** 20 + 1,
        ...(fixed ? { max_samples: 2 ** 20 + 1 } : {}),
        min_cpu_time: 0,
      });

      expect(stats.samples).toHaveLength(2 ** 20 + 1);
      expect(stats.plan?.samples).toBe(2 ** 20 + 1);
      expect(stats.ticks).toBe(2 ** 20 + 1);
      expect(stats.avg).toBe(1);
    }
  });

  it('protects returned benchmark results from dead-code elimination', async () => {
    let result = 0;
    const consumed: number[] = [];
    const tune = {
      ...fast,
      batch_threshold: 0,
      $consume: (value: number) => consumed.push(value),
    } as any;

    await measure(function* () {
      yield () => ++result;
    }, tune);

    expect(consumed.at(-1)).toBe(result);

    const consumedResults = consumed.length;
    await measure(function* () {
      yield () => {
        result++;
      };
    }, tune);

    expect(consumed).toHaveLength(consumedResults);
  });

  it.each(['time', 'manual'])('rejects a user-supplied %s timer', async (key) => {
    await expect(
      measure(function* () {
        yield { [key]: () => 1 };
      }, fast)
    ).rejects.toThrow('Yield the function to measure');
  });

  it.each([3, 5])('measures every call in a batch of %i iterations', async (batchSamples) => {
    const factories = [
      (work: () => void) => work,
      (work: () => void) => async () => work(),
      (work: () => void) =>
        function* () {
          yield {
            step: ({ input: value }: { input: number }) => {
              expect(value).toBe(42);
              work();
            },
            input: () => 42,
          };
        },
    ];
    for (const create of factories) {
      let clock = 0;
      let calls = 0;
      const stats = await measure(
        create(() => {
          calls++;
          clock += 10;
        }),
        {
          now: () => clock,
          gc: false,
          heap: false,
          warmup_time: 0,
          batch: true,
          batch_samples: batchSamples,
          min_samples: 3,
          max_samples: 3,
          min_cpu_time: 0,
        }
      );
      expect(calls).toBe(1 + 3 * batchSamples);
      expect(stats.ticks).toBe(3 * batchSamples);
      expect(stats.samples).toEqual([10, 10, 10]);
      expect(stats.avg).toBe(10);
    }
  });

  it('prepares a fresh input for each batched call outside the timed window', async () => {
    let clock = 0;
    const stats = await measure(
      function* () {
        yield {
          input: () => {
            clock += 5000;
            return [1];
          },
          step: ({ input: items }: { input: number[] }) => {
            clock += 10;
            expect(items.pop()).toBe(1);
          },
        };
      },
      {
        now: () => clock,
        gc: false,
        warmup_time: 0,
        batch: true,
        batch_samples: 5,
        min_samples: 3,
        max_samples: 3,
        min_cpu_time: 0,
      }
    );
    expect(stats.ticks).toBe(15);
    expect(stats.samples).toEqual([10, 10, 10]);
  });

  it('rejects a function that takes parameters', async () => {
    await expect(measure(((state: any) => state) as any, fast)).rejects.toThrow(
      'expected generator or one-shot function'
    );
  });
});

describe('heap accounting', () => {
  const heapTune = { min_cpu_time: 1, min_samples: 20 } as const;
  const heapOf = async (fn: () => any) =>
    (await new B('heap', fn).run(true, heapTune)).runs[0].stats!.heap!;

  it('reports zero for work that stays on small integers and reused objects', async () => {
    // Values are masked to stay inside the 31 bit Smi range so nothing boxes
    const v = { x: 1, y: 2, z: 3 };
    const heap = await heapOf(() => {
      let s = 0;
      for (let i = 0; i < 1000; i++) {
        v.x = (i * 3) & 0xffff;
        v.y = (v.x + v.y) & 0xffff;
        s = (s + v.y) & 0xffff;
      }
      return s;
    });

    expect(heap.p50).toBeLessThan(1);
  });

  it('reports the bytes each iteration allocates', async () => {
    const heap = await heapOf(() => {
      const out: number[][] = [];
      for (let i = 0; i < 1000; i++) out.push([i, i, i]);
      return out;
    });

    // A thousand three-element arrays plus the list holding them, returned
    // so the optimizer cannot remove them
    expect(heap.p50).toBeGreaterThan(80_000);
    expect(heap.p50).toBeLessThan(130_000);
  });

  it('counts typed array stores held outside the JS heap', async () => {
    const heap = await heapOf(() => new Uint8Array(4096));

    expect(heap.p50).toBeGreaterThanOrEqual(4096);
  });
});

describe('sample lifecycle', () => {
  it.each(['before', 'after'] as const)(
    'drains a fresh queue on every call with %s',
    async (hook) => {
      let clock = 0;
      const benchmark = new B('drain queue', function* () {
        const queue: number[] = [];
        const fill = () => {
          queue.push(1, 2, 3);
          clock += 1_000;
        };
        if (hook === 'after') fill();

        yield {
          [hook]: fill,
          step: () => {
            while (queue.length) {
              queue.pop();
              clock += 10;
            }
          },
        };
      });
      const tune = {
        now: () => clock,
        gc: false,
        heap: false,
        warmup_samples: 0,
        min_samples: 3,
        min_cpu_time: 0,
      };
      const pilot = (await benchmark.run(true, tune)).runs[0].stats!;
      const replay = (await benchmark.run(true, tune, [pilot.plan])).runs[0].stats!;

      for (const stats of [pilot, replay]) {
        expect(stats.plan?.batch).toBe(false);
        expect(stats.ticks).toBe(3);
        expect(stats.samples).toEqual([30, 30, 30]);
      }
    }
  );

  it('runs synchronous hooks in the same turn and awaits a hook that returns a thenable', async () => {
    let calls = 0;
    let ready = false;
    let cleaned = true;
    let clock = 0;
    const benchmark = new B('reset state', function* () {
      yield {
        before() {
          expect(cleaned).toBe(true);
          cleaned = false;
          if (calls % 2) {
            return {
              // oxlint-disable-next-line unicorn/no-thenable
              then(resolve: () => void) {
                ready = true;
                resolve();
              },
            };
          }
          ready = true;
          queueMicrotask(() => {
            ready = false;
          });
          return calls;
        },
        step() {
          expect(ready).toBe(true);
          calls++;
          clock += 10;
        },
        after() {
          ready = false;
          if (calls % 2)
            return Promise.resolve().then(() => {
              cleaned = true;
            });
          cleaned = true;
        },
      };
    });
    const trial = await benchmark.run(true, {
      now: () => clock,
      gc: false,
      heap: false,
      warmup_time: 100,
      min_samples: 4,
      max_samples: 4,
      min_cpu_time: 0,
    });
    expect(trial.runs[0].stats?.samples).toEqual([10, 10, 10, 10]);
    expect(cleaned).toBe(true);
  });

  it.each(['before', 'after'] as const)('rejects concurrent calls with %s', async (hook) => {
    const benchmark = new B(
      'concurrent work',
      function* () {
        yield { [hook]: () => {}, step: () => {} };
      },
      { concurrency: 2 }
    );
    await expect(benchmark.run(true)).rejects.toThrow('expected concurrency: 1');
  });
});

describe('composing a benchmark suite', () => {
  it('calibrates only the selected benchmark types', async () => {
    bench('function', () => 42);
    bench('generator', function* () {
      yield () => 42;
    });
    bench('empty generator', function* () {
      yield () => {};
    });

    const result = await run({
      format: 'quiet',
      filter: /^empty generator$/,
      tune: fast,
      calibrate: fast,
    });

    expect(result.benchmarks.map((trial) => trial.alias)).toEqual(['empty generator']);
    expect(result.context.cpu.freq).toBeGreaterThan(0);
    expect(result.context.noop.fn?.avg).toBeGreaterThan(0);
    expect(result.context.noop.fn_gc?.avg).toBeGreaterThan(0);
  });

  it('runs grouped and parameterized benchmarks with readable names', async () => {
    group('arrays', () => {
      bench('create', () => []);
      bench('fill $size', { args: { size: [10, 100] } }, () => []);
    });

    const result = await run({ format: 'quiet', tune: fast, calibrate: fast });

    expect(result.layout).toContainEqual(expect.objectContaining({ name: 'arrays' }));
    expect(result.benchmarks.map((trial) => trial.alias)).toEqual(['create', 'fill $size']);
    expect(result.benchmarks[1].runs.map((item) => item.name)).toEqual(['fill 10', 'fill 100']);
    for (const trial of result.benchmarks) {
      for (const benchmarkRun of trial.runs) expectUsefulStats(benchmarkRun.stats);
    }
  });

  it('runs only benchmarks selected by a filter', async () => {
    bench('array push', () => {});
    bench('array pop', () => {});

    const result = await run({
      format: 'quiet',
      filter: /push/,
      tune: fast,
      calibrate: fast,
    });

    expect(result.benchmarks.map((trial) => trial.alias)).toEqual(['array push']);
  });

  it('emits a JSON report that can omit bulky diagnostic data', async () => {
    bench('serialize', () => {});
    let output = '';

    await run({
      format: { json: { debug: false, samples: false } },
      tune: fast,
      calibrate: fast,
      print: (text: string) => {
        output += text;
      },
    });

    const report = JSON.parse(output);
    expect(report.benchmarks[0].alias).toBe('serialize');
    expect(report.benchmarks[0].runs[0].stats.samples).toBeNull();
    expect(report.benchmarks[0].runs[0].stats.debug).toBe('');
    expect(report.context).toEqual(expect.objectContaining({ runtime: expect.any(String) }));
  });
});

describe('run policy', () => {
  it('captures benchmark failures by default and can surface them to callers', async () => {
    const failingBenchmark = () => {
      throw new Error('boom');
    };

    const trial = await new B('failure', failingBenchmark).run(false, fast);
    expect(trial.runs[0].error).toEqual(expect.objectContaining({ message: 'boom' }));
    expect(trial.runs[0].stats).toBeUndefined();

    await expect(new B('failure', failingBenchmark).run(true, fast)).rejects.toThrow('boom');
  });
});
