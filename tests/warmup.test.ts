import { describe, expect, it } from 'vitest';
import { B, measure } from '../src/bench/index.ts';
import type { BlockPlan, MeasureOptions } from '../src/bench/types.ts';

describe('adaptive warmup', () => {
  it.each(['sync', 'async'])(
    'batches %s work that becomes fast after cold first calls',
    async (kind) => {
      let clock = 0;
      let calls = 0;
      const work = () => {
        clock += [2_000_000, 200_000, 100_000][calls++] ?? 1_000;
        return calls;
      };
      const fn = kind === 'async' ? async () => work() : work;

      const stats = await measure(fn as any, {
        now: () => clock,
        gc: false,
        min_samples: 1,
        max_samples: 1,
        min_cpu_time: 0,
      });

      expect(stats.plan?.batch).toBe(true);
      expect(stats.p50).toBe(1_000);
    }
  );

  it('reports a settled workload and keeps measuring when the budget runs out', async () => {
    let clock = 0;
    let calls = 0;
    const settled = await measure(
      () => {
        clock += clock < 3_000_000 ? 100_000 : 10_000;
        return ++calls;
      },
      { now: () => clock, gc: false, min_samples: 1, max_samples: 1, min_cpu_time: 0 }
    );
    expect(settled.warmup?.phase).toBe('sampling');
    expect(settled.warmup?.time).toBeGreaterThanOrEqual(10_000_000);
    expect(settled.warmup?.time).toBeLessThan(500_000_000);
    expect(settled.plan?.batch).toBe(true);
    expect(settled.p50).toBe(10_000);

    clock = 0;
    const unsettled = await measure(
      () => {
        clock += ++calls % 2 ? 100_000 : 200_000;
      },
      {
        now: () => clock,
        gc: false,
        warmup_time: 2_000_000,
        min_samples: 1,
        max_samples: 1,
        min_cpu_time: 0,
      }
    );
    expect(unsettled.unsettled).toBe(true);
    expect(unsettled.warmup).toBeUndefined();
    expect(clock - unsettled.avg).toBeGreaterThanOrEqual(2_000_000);
    expect(clock - unsettled.avg).toBeLessThanOrEqual(2_200_000);
  });

  it.each([8_000, 100_000])('finishes stable %i ns work before the deadline', async (cost) => {
    let clock = 0;
    let calls = 0;
    const collections: number[] = [];
    const stats = await measure(
      () => {
        clock += cost;
        return ++calls;
      },
      {
        now: () => clock,
        gc: () => {
          collections.push(calls);
        },
        min_samples: 1,
        max_samples: 1,
        min_cpu_time: 0,
      }
    );

    const warmupTime = (calls - stats.ticks) * cost;
    expect(warmupTime).toBeGreaterThanOrEqual(5_000_000);
    expect(warmupTime).toBeLessThan(500_000_000);
    expect(stats.warmup?.time).toBe(warmupTime);
    expect(collections).toEqual([1]);
    expect(stats.p50).toBe(cost);
    expect(stats.plan?.batch).toBe(cost < 65_536);
  });

  it.each([false, true])('settles a consistent 20 ms call with self-timing %s', async (manual) => {
    let clock = 0;
    const work = () => {
      clock += 20e6;
      return 20e6;
    };
    const options = { now: () => clock, gc: false as const, min_samples: 20, min_cpu_time: 200e6 };
    const stats = manual
      ? await measure(function* () {
          yield { time: work };
        }, options)
      : await measure(work, options);

    expect(stats.warmup?.time).toBeLessThanOrEqual(500e6);
    expect(stats.unsettled).toBeUndefined();
    expect(stats.samples).toEqual(Array(20).fill(20e6));
  });

  it('accepts a broad, repeatable distribution', async () => {
    let clock = 0;
    let calls = 0;
    const stats = await measure(
      () => {
        clock += ++calls % 2 ? 100_000 : 200_000;
      },
      {
        now: () => clock,
        gc: false,
        batch: false,
        min_samples: 120,
        min_cpu_time: 0,
      }
    );

    expect(stats.warmup).toBeDefined();
    expect(stats.unsettled).toBeUndefined();
    expect(stats.timingShift).toBe(false);
    expect(stats.samples).toEqual([...Array(60).fill(100_000), ...Array(60).fill(200_000)]);
  });

  it.each([false, true])(
    'flags a shift after settling and retains both speeds with batching %s',
    async (batch) => {
      let clock = 0;
      const size = batch ? 4 : 1;
      const initial = 250_000 / size;
      const changed = batch ? initial / 2 : initial * 2;
      const stats = await measure(
        () => {
          clock += clock < 55e6 ? initial : changed;
        },
        {
          now: () => clock,
          gc: false,
          batch,
          batch_samples: batch ? size : 0,
          warmup_time: 50e6,
          min_samples: 120,
          min_cpu_time: 0,
        }
      );

      expect(stats.warmup).toBeDefined();
      expect(stats.timingShift).toBe(true);
      expect(stats.samples).toHaveLength(120);
      expect(stats.samples).toContain(initial);
      expect(stats.samples).toContain(changed);
      expect(clock).toBe(stats.warmup!.time + stats.samples.reduce((sum, ns) => sum + ns * size, 0));
    }
  );

  it.each([5, 10, 15])('detects a sustained shift after sample %i of 20', async (offset) => {
    let clock = 0;
    const stats = await measure(
      () => {
        clock += clock < 400e6 + offset * 10e6 ? 10e6 : 20e6;
      },
      { now: () => clock, gc: false, min_samples: 20, min_cpu_time: 200e6 }
    );

    expect(stats.samples).toEqual([...Array(offset).fill(10e6), ...Array(20 - offset).fill(20e6)]);
    expect(stats.timingShift).toBe(true);
  });

  it.each([95, 96, 105])('detects the same early shift across %i samples', async (count) => {
    let clock = 0;
    const stats = await measure(
      () => {
        clock += clock < 410e6 ? 1e6 : 2e6;
      },
      { now: () => clock, gc: false, min_samples: count, min_cpu_time: 0 }
    );
    expect(stats.samples).toEqual([...Array(10).fill(1e6), ...Array(count - 10).fill(2e6)]);
    expect(stats.timingShift).toBe(true);
  });

  it('reports a sustained slowdown even when the original speed returns', async () => {
    let clock = 0;
    const stats = await measure(
      () => {
        clock += clock >= 450e6 && clock < 650e6 ? 20e6 : 10e6;
      },
      { now: () => clock, gc: false, min_samples: 20, min_cpu_time: 200e6 }
    );
    expect(stats.timingShift).toBe(true);
    expect(stats.samples).toEqual([...Array(10).fill(10e6), ...Array(10).fill(20e6)]);
  });

  it('keeps an isolated slow sample without reporting a timing shift', async () => {
    let clock = 0;
    let calls = 0;
    const stats = await measure(
      () => {
        clock += ++calls === 10 ? 5_000_000 : 100_000;
      },
      {
        now: () => clock,
        gc: false,
        batch: false,
        warmup_samples: 0,
        min_samples: 20,
        min_cpu_time: 0,
      }
    );
    expect(stats.timingShift).toBe(false);
    expect(stats.max).toBe(5_000_000);
  });

  it('stops warmup when the first call exhausts its budget', async () => {
    let clock = 0;
    let calls = 0;
    const stats = await measure(
      () => {
        clock += 600_000_000;
        calls++;
      },
      {
        now: () => clock,
        gc: false,
        min_samples: 1,
        max_samples: 1,
        min_cpu_time: 0,
      }
    );

    expect(calls - stats.ticks).toBe(1);
    expect(stats.unsettled).toBe(true);
    expect(stats.plan?.batch).toBe(false);
  });

  it('includes slow parameter and cleanup hooks in the warmup budget', async () => {
    let clock = 0;
    let pending = false;
    await measure(
      function* () {
        yield {
          0: () => {
            clock += 400_000;
            return 1;
          },
          bench: (value: number) => {
            expect(pending).toBe(false);
            pending = true;
            clock += 1_000;
            return value;
          },
          after: async () => {
            clock += 400_000;
            pending = false;
          },
        };
      },
      {
        now: () => clock,
        gc: false,
        batch: false,
        warmup_time: 2_000_000,
        min_samples: 1,
        max_samples: 1,
        min_cpu_time: 0,
      }
    );

    expect(clock - 801_000).toBeGreaterThanOrEqual(2_000_000);
    expect(clock - 801_000).toBeLessThan(3_000_000);
    expect(pending).toBe(false);
  });

  it('warms a fresh block before replaying an unbatched pilot plan', async () => {
    let clock = 0;
    let calls = 0;
    const plan: BlockPlan = { batch: false, batch_samples: 0, batch_unroll: 4, samples: 7 };
    const tune: MeasureOptions = {
      now: () => clock,
      gc: false,
    };
    const trial = await new B('cold block', () => {
      clock += [2_000_000, 200_000, 100_000][calls++] ?? 1_000;
    }).run(true, tune, [plan]);

    expect(calls - plan.samples).toBeGreaterThan(3);
    expect(trial.runs[0].stats?.plan).toEqual(plan);
    expect(trial.runs[0].stats?.p50).toBe(1_000);
    expect(trial.runs[0].stats?.optimization?.natural).toBeUndefined();
  });
});
