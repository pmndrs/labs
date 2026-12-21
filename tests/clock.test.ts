import { describe, expect, it } from 'vitest';
import { B, measure } from '../src/bench/index.ts';
import { calibrateClock } from '../src/bench/lib/clock.ts';
import { runStatus } from '../src/cli/run-view.ts';
import { classify } from '../src/stats.ts';
import { trimStats } from '../src/store.ts';

describe('clock-aware browser sampling', () => {
  it('preserves effect size across a 5 microsecond timer', async () => {
    let probe = 0;
    const clock = calibrateClock(() => Math.floor(++probe / 10) * 5000);
    const medians: number[] = [];
    for (const duration of [70000, 73000]) {
      let elapsed = 0;
      const work = () => {
        elapsed += duration;
        return elapsed;
      };
      const stats = await measure(work, {
        ...clock,
        now: () => Math.floor(elapsed / 5000) * 5000,
        gc: false,
        warmup_samples: 0,
        min_samples: 1000,
        max_samples: 1000,
        min_cpu_time: 0,
      });
      expect(stats.plan?.batch).toBe(true);
      expect(stats.plan!.batch_samples * duration).toBeGreaterThanOrEqual(1e6);
      expect(stats.p50).toBeCloseTo(duration, -3);
      medians.push(stats.p50);
    }
    expect(
      classify(Array(8).fill(medians[0]), Array(8).fill(medians[1]), {
        alpha: 0.05,
        minDelta: 0.05,
      }).verdict
    ).toBe('neutral');
  });

  it('batches a pilot that speeds up after calibration and replays its warmed plan', async () => {
    let elapsed = 0;
    let probe = 0;
    const tune = {
      ...calibrateClock(() => ++probe * 41),
      now: () => elapsed,
      gc: false,
      heap: false,
      min_samples: 20,
      min_cpu_time: 0,
    };
    const bench = new B('late speedup', () => {
      elapsed += elapsed < 30e6 ? 25_000 : 820;
    });
    const pilot = (await bench.run(true, tune)).runs[0].stats!;
    expect(pilot.plan?.batch).toBe(true);
    expect(pilot.plan!.batch_samples * 820).toBeGreaterThanOrEqual(1e6);
    expect(pilot.clockFloor).toBeUndefined();
    expect(pilot.samples).toEqual(Array(20).fill(820));

    elapsed = 0;
    const replay = (await bench.run(true, tune, [pilot.plan])).runs[0].stats!;
    expect(replay.plan).toEqual(pilot.plan);
    expect(replay.samples).toEqual(pilot.samples);
  });

  it('sizes batches when warmed calls take less than a clock tick', async () => {
    let elapsed = 0;
    let probe = 0;
    const stats = await measure(
      () => {
        elapsed += elapsed < 10e6 ? 1_200_000 : 2_000;
      },
      {
        ...calibrateClock(() => ++probe * 5_000),
        now: () => Math.floor(elapsed / 5_000) * 5_000,
        gc: false,
        min_samples: 20,
        min_cpu_time: 200e6,
      }
    );

    expect(stats.plan!.batch).toBe(true);
    expect(stats.p50).toBeCloseTo(2_000, -1);
    expect(stats.ticks * 2_000).toBeLessThan(205e6);
    expect(stats.warmup).toBeDefined();
    expect(stats.clockFloor).toBeUndefined();
  });

  it.each([undefined, true])(
    'rechecks a batch after calls slow down with batch=%s',
    async (batch) => {
      let elapsed = 0;
      let probe = 0;
      const stats = await measure(
        () => {
          elapsed += elapsed < 10e6 ? 1_000 : 50_000;
        },
        {
          ...calibrateClock(() => ++probe * 41),
          now: () => elapsed,
          gc: false,
          batch,
          min_samples: 20,
          min_cpu_time: 200e6,
        }
      );

      expect(stats.plan!.batch).toBe(batch === true);
      expect(stats.p50).toBe(50_000);
      expect(stats.plan!.batch_samples * stats.p50).toBeLessThanOrEqual(2e6);
      expect(stats.warmup).toBeDefined();
    }
  );

  it('keeps a well-sized batch through a single warm-up pause', async () => {
    let elapsed = 0;
    let probe = 0;
    const stats = await measure(
      () => {
        if (elapsed === 90e6) elapsed += 23e6;
        elapsed += 1_000;
      },
      {
        ...calibrateClock(() => ++probe * 20_000),
        now: () => Math.floor(elapsed / 20_000) * 20_000,
        gc: false,
        warmup_time: 200e6,
        warmup_settle: 100e6,
        min_samples: 20,
        min_cpu_time: 0,
      }
    );
    expect(stats.warmup).toBeDefined();
    expect(stats.samples).toEqual(Array(20).fill(1_000));
    expect(stats.clockFloor).toBeUndefined();
  });

  it.each([5, 7, 15])(
    'corrects a batch that exhausts warm-up after a slowdown at %i ms',
    async (ms) => {
      let elapsed = 0;
      let probe = 0;
      const stats = await measure(
        () => {
          elapsed += elapsed < ms * 1e6 ? 1_000 : 1e6;
        },
        {
          ...calibrateClock(() => ++probe * 41),
          now: () => elapsed,
          gc: false,
          min_samples: 20,
          min_cpu_time: 200e6,
        }
      );
      expect(stats.plan!.batch).toBe(false);
      expect(stats.samples).toEqual(Array(200).fill(1e6));
      expect(stats.unsettled).toBe(true);
    }
  );

  it('times threshold workloads individually on a fine clock', async () => {
    let probe = 0;
    const clock = calibrateClock(() => ++probe * 40);
    for (const duration of [64_000, 67_000]) {
      let elapsed = 0;
      const stats = await measure(() => (elapsed += duration), {
        ...clock,
        now: () => elapsed,
        gc: false,
        min_samples: 3,
        min_cpu_time: 0,
      });
      expect(stats.plan?.batch).toBe(false);
      expect(stats.samples).toEqual(Array(3).fill(duration));
    }
  });

  it.each([false, true])('replays a bench pinned to batching %s across its cases', async (batch) => {
    let elapsed = 0;
    const duration = batch ? 200_000 : 1_000;
    const bench = new B('case $x', () => (elapsed += duration), { args: { x: [1, 2] }, batch });
    const tune = {
      now: () => elapsed,
      gc: false,
      heap: false,
      batch_floor: 4_000,
      warmup_samples: 0,
      min_samples: 3,
      min_cpu_time: 0,
    };
    const pilot = await bench.run(true, tune);
    const plans = pilot.runs.map((run) => run.stats!.plan!);
    const replay = await bench.run(true, tune, plans);
    for (const run of [...pilot.runs, ...replay.runs]) {
      expect(run.stats?.plan?.batch).toBe(batch);
      expect(run.stats?.samples).toEqual(Array(3).fill(duration));
      expect(run.stats?.clockFloor).toBe(batch ? undefined : 4_000);
    }
    expect(replay.runs.map((run) => run.stats?.plan)).toEqual(plans);
  });

  it('raises sample duration for coarse clocks and rejects a frozen clock', () => {
    let probe = 0;
    expect(calibrateClock(() => Math.floor(++probe / 10) * 100000)).toMatchObject({
      batch_threshold: 20e6,
      batch_duration: 20e6,
      batch_max: 20e6,
      batch_floor: 10e6,
      warmup_window: 20e6,
    });
    expect(() => calibrateClock(() => 0)).toThrow('clock did not advance');
  });

  it.each([2_000, 750_000])('reports clock limits for a %i ns body with a hook', async (duration) => {
    let probe = 0;
    let elapsed = 0;
    const clock = calibrateClock(() => Math.floor(++probe / 10) * 5_000);
    const benchmark = new B('hooked bench', function* () {
      yield {
        before: () => (elapsed += 1_000_000),
        step: () => (elapsed += duration),
      };
    });
    const trial = await benchmark.run(true, {
      ...clock,
      now: () => Math.floor(elapsed / 5_000) * 5_000,
      gc: false,
      heap: false,
      warmup_samples: 0,
      min_samples: 4,
      min_cpu_time: 0,
    });
    const [run] = trial.runs;
    const saved = trimStats(run.stats!);
    const status = runStatus(trial, { ...run, stats: saved }, { fn_gc: { avg: 5_000 } }, 0.05);

    expect(saved.plan?.batch).toBe(false);
    expect(saved.samples).toHaveLength(4);
    if (duration < clock.batch_floor!) {
      expect(status.problem).toBe('clock-resolution');
      expect(status.message).toContain('500.00 µs');
    } else {
      expect(status.symbol).toBe('✓');
    }
  });
});
