import { afterEach, describe, expect, it, vi } from 'vitest';
import { measure } from '../src/bench/lib/measure.ts';
import { optimization } from '../src/bench/lib/optimization.ts';
import type { OptimizationTier } from '../src/bench/types.ts';

// The workload has a TurboFan entry while the sampling frame starts in Maglev.
vi.mock('../src/bench/lib/optimization.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/bench/lib/optimization.ts')>()),
  optimization: {
    tier: () => 'TurboFan',
    samplingTier: (workload: OptimizationTier, harness: OptimizationTier, batched: boolean) =>
      !batched || workload === harness ? workload : null,
    shouldWaitForPromotion: (tier: OptimizationTier | undefined, requested: boolean) =>
      requested && tier === 'Maglev',
    turboFan: { prepare: () => false, compile: () => true },
    frame: "$now() >= 30_000 ? 'TurboFan' : 'Maglev'",
  },
}));

describe('unbatched tier verification', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { signal: true, budget: undefined, tier: 'FTL' },
    { signal: false, budget: undefined, tier: 'DFG' },
    { signal: true, budget: 20e6, tier: 'DFG' },
  ])(
    'uses a natural promotion signal of $signal with budget $budget',
    async ({ signal, budget, tier }) => {
      let clock = 0;
      vi.spyOn(optimization!, 'tier').mockImplementation(() => (clock < 450e6 ? 'DFG' : 'FTL'));
      vi.spyOn(optimization!, 'shouldWaitForPromotion').mockImplementation(
        (current, requested) => signal && !requested && current === 'DFG'
      );
      const stats = await measure(() => (clock += clock < 450e6 ? 1e6 : 0.5e6), {
        now: () => clock,
        gc: false,
        heap: false,
        batch: false,
        warmup_time: budget,
        min_samples: 3,
        max_samples: 3,
        min_cpu_time: 0,
      });
      expect(stats.optimization?.target).toBeUndefined();
      expect(stats.optimization?.benchmark?.[0]?.tier).toBe(tier);
      expect(stats.samples).toEqual(Array(3).fill(tier === 'FTL' ? 0.5e6 : 1e6));
      if (budget) expect(stats.optimization!.benchmark![0]!.time).toBe(budget);
    }
  );

  it.each`
    scenario                            | promotion   | budget       | tier          | earliest | latest
    ${'uses the normal warm-up'}        | ${0}        | ${undefined} | ${'TurboFan'} | ${400}   | ${425}
    ${'waits for a late promotion'}     | ${450}      | ${undefined} | ${'TurboFan'} | ${450}   | ${475}
    ${'stops if promotion never comes'} | ${Infinity} | ${undefined} | ${'Maglev'}   | ${500}   | ${501}
    ${'honors an explicit time budget'} | ${150}      | ${100}       | ${'Maglev'}   | ${100}   | ${125}
  `('$scenario', async ({ promotion, budget, tier, earliest, latest }) => {
    let clock = 0;
    vi.spyOn(optimization!.turboFan!, 'prepare').mockReturnValue(true);
    vi.spyOn(optimization!, 'tier').mockImplementation(() =>
      clock >= promotion * 1e6 ? 'TurboFan' : 'Maglev'
    );
    const stats = await measure(() => (clock += clock >= promotion * 1e6 ? 0.5e6 : 1e6), {
      now: () => clock,
      gc: false,
      heap: false,
      batch: false,
      warmup_time: budget === undefined ? undefined : budget * 1e6,
      min_samples: 3,
      max_samples: 3,
      min_cpu_time: 0,
    });
    const start = stats.optimization!.benchmark![0]!;
    expect(start.tier).toBe(tier);
    expect(start.time / 1e6).toBeGreaterThanOrEqual(earliest);
    expect(start.time / 1e6).toBeLessThan(latest);
    expect(stats.samples).toEqual(Array(3).fill(tier === 'TurboFan' ? 0.5e6 : 1e6));
  });
});

describe('batched tier verification', () => {
  it('shares one deadline between workload and sampling warmup', async () => {
    let clock = 0;
    const stats = await measure(() => (clock += 1_000), {
      now: () => clock,
      gc: false,
      batch: true,
      batch_samples: 1,
      warmup_samples: 5,
      warmup_window: 1,
      warmup_time: 5_000,
      warmup_settle: 0,
      min_samples: 2,
      max_samples: 8,
      min_cpu_time: 0,
      heap: false,
    });
    expect(clock - stats.ticks * 1_000).toBe(5_000);
    expect(stats.unsettled).toBe(true);
    expect(stats.samples).toEqual([1_000, 1_000]);
  });

  it.each([
    { budget: 100_000, expected: 'TurboFan' },
    { budget: 10_000, expected: null },
  ])(
    'resolves a stable batch within its warmup budget of $budget ns',
    async ({ budget, expected }) => {
      let clock = 0;
      const stats = await measure(() => (clock += 1_000), {
        now: () => clock,
        gc: false,
        batch: true,
        batch_samples: 1,
        warmup_samples: 2,
        warmup_window: 1,
        warmup_time: budget,
        warmup_settle: 1_000,
        min_samples: 2,
        max_samples: 2,
        min_cpu_time: 0,
        heap: false,
      });
      expect(stats.samples).toEqual([1_000, 1_000]);
      expect(stats.optimization?.benchmark?.[0]?.tier ?? null).toBe(expected);
      expect(stats.optimization?.benchmarkEnd).toEqual([expected]);
      if (expected) {
        expect(clock - stats.ticks * 1_000).toBeGreaterThanOrEqual(30_000);
        expect(clock - stats.ticks * 1_000).toBeLessThan(budget);
      } else {
        expect(clock - stats.ticks * 1_000).toBeGreaterThanOrEqual(budget);
        expect(clock - stats.ticks * 1_000).toBeLessThan(30_000);
      }
    }
  );
});
