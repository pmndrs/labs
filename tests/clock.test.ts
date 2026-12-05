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
        bench: () => (elapsed += duration),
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
