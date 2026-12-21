import { describe, expect, it } from 'vitest';
import { compareJson, runJson } from '../src/cli/json.ts';
import { compare, comparisonExitCode } from '../src/compare.ts';
import { defineConfig } from '../src/config.ts';
import type { FreqSample, SavedResult } from '../src/store.ts';

const config = defineConfig({ benchDir: '.' });

function result(name: string, medians: number[], drift = 0, paired?: FreqSample[]): SavedResult {
  const samples = medians.flatMap((m) => [m * 0.99, m, m * 1.01]).sort((a, b) => a - b);
  return {
    name,
    timestamp: '2026-01-01T00:00:00.000Z',
    hardware: { cpu: 'test cpu', arch: 'arm64', runtime: 'node', freq: 4 },
    blocks: medians.length,
    environment: {
      freqs: [{ file: 'a.bench.ts', runFreq: 4, postFreq: 4 * (1 - drift) }],
      ...(paired ? { paired } : {}),
    },
    files: [
      {
        file: 'a.bench.ts',
        benchmarks: [
          {
            alias: 'parse',
            group: 0,
            baseline: false,
            gcMode: true,
            kind: 'static',
            style: { compact: false, highlight: false },
            runs: [
              {
                name: 'parse',
                args: {},
                stats: {
                  kind: 'fn',
                  samples,
                  min: samples[0],
                  max: samples.at(-1)!,
                  avg: medians.reduce((a, b) => a + b, 0) / medians.length,
                  p25: samples[0],
                  p75: samples.at(-1)!,
                  p99: samples.at(-1)!,
                  blocks: { medians, freqs: medians.map(() => 4), spreads: medians.map(() => 0) },
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

const steady = [100, 100.4, 99.7, 100.2, 99.9, 100.1, 99.8, 100.3];
const scattered = [80, 130, 95, 120, 70, 110, 100, 90];

describe('agent output', () => {
  it('exports per-block tier times without changing the performance judgment', () => {
    const run = result('tiers', steady);
    const before = runJson(run, config, true).benches[0];
    const stats = run.files[0].benchmarks[0].runs[0].stats!;
    stats.optimization = {
      mode: 'natural',
      benchmark: [{ tier: 'TurboFan', time: 30e6 }, null],
      workload: [{ tier: 'TurboFan', time: 12e6 }, null],
      harness: [
        { tier: 'TurboFan', time: 25e6 },
        { tier: 'Maglev', time: 7e6 },
      ],
    };
    stats.warmup = { time: 40e6, phase: 'sampling' };
    const after = runJson(run, config, true).benches[0];
    expect(after.optimization).toEqual(stats.optimization);
    expect(after.warmup).toEqual(stats.warmup);
    expect(after.timeNs).toEqual(before.timeNs);
    expect(after.status).toBe(before.status);
  });

  it('labels collection activity and omits duration comparisons with other GC event semantics', () => {
    const baseline = result('a', steady);
    const candidate = result('b', steady);
    for (const run of [baseline, candidate]) {
      run.files[0].benchmarks[0].runs[0].stats!.gc = {
        total: 1000,
        max: 1000,
        count: 1,
        minor: 0,
        major: 1,
        incremental: 0,
        weak: 0,
        other: 0,
        elapsed: 10000,
        timed: 10000,
        iterations: 10,
      };
    }
    const gc = candidate.files[0].benchmarks[0].runs[0].stats!.gc!;
    if ('total' in gc) gc.durationKind = 'collection';
    expect(runJson(candidate, config, true).benches[0].gc).toMatchObject({
      durationKind: 'collection',
      perIterationNs: 100,
    });
    const compared = compare(baseline, candidate, config).benches[0];
    expect(compared.kind).toBe('eligible');
    if (compared.kind === 'eligible') expect(compared.gc).toBeUndefined();
  });

  it('keeps uncertain boundary activity distinct from zero GC time', () => {
    const run = result('a', steady);
    run.files[0].benchmarks[0].runs[0].stats!.gc = {
      durationKind: 'collection',
      clockUncertaintyNs: 100,
      boundaryUncertain: 1,
      total: 0,
      max: 0,
      count: 0,
      minor: 0,
      major: 0,
      incremental: 0,
      weak: 0,
      other: 0,
      elapsed: 10000,
      timed: 10000,
      iterations: 10,
    };
    expect(runJson(run, config, true).benches[0].gc).toMatchObject({
      durationKind: 'collection',
      boundaryUncertain: 1,
      perIterationNs: null,
      share: null,
      maxNs: null,
    });
  });

  it('labels replay diagnostics and keeps performance verdicts independent of their cost', () => {
    const baseline = result('a', steady);
    const candidate = result('b', steady);
    for (const [i, run] of [baseline, candidate].entries()) {
      const stats = run.files[0].benchmarks[0].runs[0].stats!;
      stats.gc = {
        source: 'replay',
        total: 1000 * (i + 1),
        max: 1000,
        count: 1,
        minor: 0,
        major: 1,
        incremental: 0,
        weak: 0,
        other: 0,
        elapsed: 10000,
        timed: 10000,
        iterations: 10,
      };
      stats.heap = { min: 32, max: 64, p50: 32 * (i + 1), source: 'replay' };
    }
    expect(runJson(candidate, config, true).benches[0]).toMatchObject({
      gc: { source: 'replay' },
      heapBytes: { source: 'replay' },
    });
    const compared = compare(baseline, candidate, config);
    expect(compared.benches[0]).toMatchObject({
      kind: 'eligible',
      verdict: 'neutral',
      gc: { candidateStats: { source: 'replay' } },
      heap: { source: 'replay' },
    });
    const baselineGc = baseline.files[0].benchmarks[0].runs[0].stats!.gc!;
    if ('total' in baselineGc) delete baselineGc.source;
    delete baseline.files[0].benchmarks[0].runs[0].stats!.heap!.source;
    expect(compare(baseline, candidate, config).benches[0]).toMatchObject({
      kind: 'skipped',
      reason: 'GC observation during sampling differs between runs',
    });
    delete baseline.files[0].benchmarks[0].runs[0].stats!.gc;
    const mixed = compare(baseline, candidate, config).benches[0];
    expect(mixed.kind).toBe('eligible');
    if (mixed.kind === 'eligible') {
      expect(mixed.gc).toBeUndefined();
      expect(mixed.heap).toBeUndefined();
    }
  });

  it('refuses mixed sampling observation modes even when no collections occurred', () => {
    const baseline = result('a', steady);
    const candidate = result('b', steady);
    baseline.hardware.runtime = candidate.hardware.runtime = 'chrome';
    candidate.files[0].benchmarks[0].runs[0].stats!.gc = {
      total: 0,
      max: 0,
      count: 0,
      minor: 0,
      major: 0,
      incremental: 0,
      weak: 0,
      other: 0,
      elapsed: 10000,
      timed: 10000,
      iterations: 10,
    };
    for (const [a, b] of [
      [baseline, candidate],
      [candidate, baseline],
    ]) {
      expect(compare(a, b, config).benches[0]).toMatchObject({
        kind: 'skipped',
        reason: 'GC observation during sampling differs between runs',
      });
    }
    baseline.files[0].benchmarks[0].runs[0].stats!.gc = {
      ...candidate.files[0].benchmarks[0].runs[0].stats!.gc!,
    };
    expect(compare(baseline, candidate, config).benches[0]).toMatchObject({
      kind: 'eligible',
      verdict: 'neutral',
    });
  });

  it('withholds a slowdown verdict when saved plans use different batching modes', () => {
    const baseline = result('a', steady);
    const candidate = result(
      'b',
      steady.map((m) => m * 1.2)
    );
    const plan = { batch: true, batch_samples: 12, batch_unroll: 4, samples: 20 };
    candidate.files[0].benchmarks[0].runs[0].stats!.plan = plan;
    const baselineStats = baseline.files[0].benchmarks[0].runs[0].stats!;
    const compareRuns = () => compare(baseline, candidate, config);
    expect(compareJson(compareRuns()).benches[0].verdict).toBe('slower');
    baselineStats.plan = plan;
    expect(comparisonExitCode(compareRuns(), true)).toBe(1);

    baselineStats.plan = { ...plan, batch: false, batch_samples: 0 };
    const mixed = compareRuns();
    expect(compareJson(mixed).benches[0]).toMatchObject({
      verdict: 'skipped',
      reason: expect.stringContaining('unbatched to batched'),
    });
    expect(comparisonExitCode(mixed, true)).toBe(2);
  });

  it.each(['yield', 'gpu'] as const)(
    'skips older %s results with an unknown timing source',
    (kind) => {
      const baseline = result('old', steady);
      const candidate = result(
        'new',
        steady.map((m) => m / 10)
      );
      const before = baseline.files[0].benchmarks[0].runs[0].stats!;
      const after = candidate.files[0].benchmarks[0].runs[0].stats!;
      before.kind = after.kind = kind;
      before.plan = { batch: false, batch_samples: 0, batch_unroll: 4, samples: 20 };
      after.plan = { ...before.plan, clock: kind === 'gpu' ? 'gpu' : 'cpu' };
      const comparison = compare(baseline, candidate, config);
      expect(comparison).toMatchObject({
        outcome: 'incomplete',
        benches: [{ kind: 'skipped', reason: expect.stringContaining('timing source') }],
      });
      expect(comparisonExitCode(comparison, true)).toBe(2);
    }
  );

  it('rejects a change of clock but compares two GPU runs', () => {
    const baseline = result('a', steady);
    const candidate = result(
      'b',
      steady.map((m) => m * 4)
    );
    const before = baseline.files[0].benchmarks[0].runs[0].stats!;
    const after = candidate.files[0].benchmarks[0].runs[0].stats!;
    after.kind = 'gpu';
    after.plan = { clock: 'gpu', batch: false, batch_samples: 0, batch_unroll: 4, samples: 20 };
    after.blocks!.freqs.fill(1);
    for (const [a, b] of [
      [baseline, candidate],
      [candidate, baseline],
    ]) {
      const mixed = compare(a, b, config);
      expect(compareJson(mixed).benches[0]).toMatchObject({
        verdict: 'skipped',
        reason: expect.stringMatching(/CPU.*GPU|GPU.*CPU/),
      });
      expect(comparisonExitCode(mixed, true)).toBe(2);
    }
    before.kind = 'gpu';
    before.plan = after.plan;
    expect(compareJson(compare(baseline, candidate, config)).benches[0]).toMatchObject({
      verdict: 'slower',
      warnings: [expect.stringContaining('GPU calibration changed')],
    });

    after.plan = { ...after.plan, reported: { metric: 'renderGpu', warmup: 5 } };
    after.measurements = { renderGpu: { unit: 'ns', values: after.samples } };
    expect(compareJson(compare(baseline, candidate, config)).benches[0].verdict).toBe('skipped');
    before.plan = after.plan;
    before.measurements = { renderGpu: { unit: 'ns', values: before.samples } };
    expect(compareJson(compare(baseline, candidate, config)).benches[0]).toMatchObject({
      metric: 'renderGpu',
      verdict: 'slower',
    });

    before.snapshot = 1;
    after.snapshot = 2;
    expect(compare(baseline, candidate, config).benches[0].kind).toBe('changed');
    after.plan = { ...after.plan, reported: { metric: 'renderGpu', warmup: 5, inputs: 'new-path' } };
    expect(compare(baseline, candidate, config).benches[0].kind).toBe('skipped');
  });

  it.each(
    [
      Array(8).fill(0),
      [0, 0, 0, 0, 100],
      [0, 0, 0, 0, 0, 0, 0, 100],
      [100, 100, 0, 100, 100, 100, 100, 100],
    ].map((medians) => [medians])
  )('requires a positive median from every block on either side (%j)', (medians) => {
    const unresolved = result('unresolved', medians);
    const resolved = result('resolved', Array(medians.length).fill(50));
    for (const [baseline, candidate, side] of [
      [unresolved, resolved, 'baseline'],
      [resolved, unresolved, 'candidate'],
    ] as const) {
      const comparison = compare(baseline, candidate, config);
      const bench = compareJson(comparison).benches[0];
      expect(bench).toMatchObject({
        verdict: 'skipped',
        reason: expect.stringMatching(new RegExp(side + '.*zero', 'i')),
      });
      expect(bench).not.toHaveProperty('change');
      expect(bench).not.toHaveProperty('ci');
      expect(bench).not.toHaveProperty('p');
      expect(comparisonExitCode(comparison, true)).toBe(2);
    }
  });

  it('keeps unresolved timings without claiming steady state or precise measurements', () => {
    const saved = result('fast', [0, 0, 0, 0, 100]);
    const stats = saved.files[0].benchmarks[0].runs[0].stats!;
    stats.warmup = { time: 50e6, phase: 'sampling' };
    stats.timingShift = false;
    expect(runJson(saved, config, true).benches[0]).toMatchObject({
      status: 'warning',
      message: expect.stringMatching(/zero/i),
      steadyState: false,
      minDetectableChange: null,
      timeNs: { min: 0, max: 101 },
    });
  });

  it('retains a zero sample when every block median is positive', () => {
    const baseline = result('a', steady);
    const candidate = result(
      'b',
      steady.map((m) => m * 1.25)
    );
    baseline.files[0].benchmarks[0].runs[0].stats!.samples[0] = 0;
    const comparison = compare(baseline, candidate, config);
    const bench = compareJson(comparison).benches[0];
    expect(bench).toMatchObject({ verdict: 'slower', change: expect.closeTo(0.25) });
    expect(comparisonExitCode(comparison, true)).toBe(1);
  });

  it('reports each bench with the same judgment as the report screen', () => {
    const passed = runJson(result('a', steady), config, true);
    expect(passed).toMatchObject({ name: 'a', saved: true, environment: { stable: true } });
    expect(passed.benches[0]).toMatchObject({ name: 'parse', status: 'passed', problem: null });

    const noisy = runJson(result('b', scattered, 0.2), config, false);
    expect(noisy.environment.stable).toBe(false);
    expect(noisy.benches[0]).toMatchObject({
      status: 'warning',
      problem: 'imprecise',
      advice: 'add blocks',
    });
    expect(noisy.benches[0].minDetectableChange).toBeGreaterThan(config.minDelta);
  });

  it('calls a neutral comparison inconclusive when it could have missed a minDelta change', () => {
    const verdict = (candidate: number[]) =>
      compareJson(compare(result('a', steady), result('b', candidate), config)).benches[0] as {
        verdict: string;
      };

    expect(verdict(steady).verdict).toBe('neutral');
    expect(verdict(scattered).verdict).toBe('inconclusive');
    expect(verdict(steady.map((m) => m * 1.2)).verdict).toBe('slower');
  });

  it('preserves precision and verdicts alongside timing diagnostics', () => {
    const baseline = result('a', steady);
    const candidate = result(
      'b',
      steady.map((m) => m * 1.2)
    );
    const stats = candidate.files[0].benchmarks[0].runs[0].stats!;
    stats.warmup = { time: 50e6, phase: 'sampling' };
    stats.timingShift = false;
    const original = runJson(candidate, config, true).benches[0];
    expect(original.steadyState).toBe(true);
    stats.timingShift = true;
    expect(runJson(candidate, config, true).benches[0]).toMatchObject({
      problem: 'timing-shift',
      steadyState: false,
      minDetectableChange: original.minDetectableChange,
    });
    stats.clockFloor = 4100;
    const warned = runJson(candidate, config, true).benches[0];
    expect(warned.problem).toBe('clock-resolution');
    expect(warned.minDetectableChange).toBe(original.minDetectableChange);
    const compared = compareJson(compare(baseline, candidate, config)).benches[0];
    expect(compared).toMatchObject({
      verdict: 'slower',
      warnings: [expect.stringMatching(/candidate.*clock minimum.*timings shifted/)],
    });
  });

  it('keeps the warmup warning and reports precision from the available block medians', () => {
    for (const medians of [steady, scattered, [100]]) {
      const saved = result('warmup', medians);
      const before = runJson(saved, config, true).benches[0];
      saved.files[0].benchmarks[0].runs[0].stats!.unsettled = true;
      expect(runJson(saved, config, true).benches[0]).toMatchObject({
        status: 'warning',
        problem: 'unsettled',
        minDetectableChange: before.minDetectableChange,
      });
    }
  });

  it('blocks timing verdicts across runtimes without hiding correctness failures', () => {
    const a = result('a', steady),
      b = result('b', steady);
    b.hardware.runtime = 'chrome';
    const comparison = compare(a, b, config);
    expect(compareJson(comparison)).toMatchObject({
      outcome: 'incomplete',
      failures: [expect.stringContaining('runtime')],
      benches: [],
    });
    expect(comparisonExitCode(comparison, false)).toBe(0);
    expect(comparisonExitCode(comparison, true)).toBe(2);

    a.files[0].benchmarks[0].runs[0].stats!.snapshot = 1;
    b.files[0].benchmarks[0].runs[0].stats!.snapshot = 2;
    expect(compare(a, b, config)).toMatchObject({
      outcome: 'failed',
      benches: [{ kind: 'changed' }],
    });

    b.files[0].benchmarks[0].runs[0].error = { message: 'bad output' };
    const failed = compare(a, b, config);
    expect(compareJson(failed)).toMatchObject({
      outcome: 'failed',
      failures: [expect.stringContaining('runtime')],
      benches: [{ verdict: 'failed', reason: expect.stringContaining('bad output') }],
    });
    expect(comparisonExitCode(failed, true)).toBe(1);
    expect(comparisonExitCode(failed, false)).toBe(1);
  });

  it('skips ambiguous saved cases and different bound arguments', () => {
    const a = result('a', steady),
      b = result('b', steady);
    const before = a.files[0].benchmarks[0].runs[0];
    before.args = { size: 100 };
    expect(compare(a, b, config).benches[0]).toMatchObject({
      kind: 'skipped',
      reason: expect.stringContaining('arguments'),
    });
    before.args = {};
    for (const side of [a, b]) {
      side.files.push(structuredClone(side.files[0]));
      const comparison = compare(a, b, config);
      expect(comparison.benches).toMatchObject([
        { kind: 'skipped', reason: expect.stringContaining('duplicate') },
      ]);
      expect(comparisonExitCode(comparison, true)).toBe(2);
      side.files.pop();
    }
  });

  it('keeps correctness and slowdown failures ahead of incomplete evidence', () => {
    const a = result('a', steady),
      b = result(
        'b',
        steady.map((x) => x * 1.3)
      );
    const trial = b.files[0].benchmarks[0];
    trial.runs.push({ name: 'new', args: {} });
    const slower = compare(a, b, config);
    expect(slower.outcome).toBe('slower');
    expect(comparisonExitCode(slower, true)).toBe(1);
    trial.runs[1].error = { message: 'failed' };
    const failed = compare(a, b, config);
    expect(failed.outcome).toBe('failed');
    expect(comparisonExitCode(failed, false)).toBe(1);
  });

  it('judges interleaved runs by the drift between paired blocks', () => {
    const together = [{ file: 'a.bench.ts', runFreq: 4, postFreq: 3.2 }];
    const apart = [{ file: 'a.bench.ts', runFreq: 3.6, postFreq: 3.2 }];
    const paired = result('b', steady, 0.2, together);
    const disturbed = result('c', steady, 0.2, apart);
    expect(runJson(paired, config, true).environment).toMatchObject({
      stable: true,
      pairedDrift: 0,
    });
    expect(runJson(disturbed, config, true).environment.stable).toBe(false);
    // The partner of an interleaved run holds the readings the run stores as paired
    const partnerOf = (run: SavedResult) => {
      const partner = result('a', steady, 0, run.environment!.freqs);
      partner.environment!.freqs = run.environment!.paired!;
      return partner;
    };
    expect(compare(partnerOf(paired), paired, config).environmentWarnings).toEqual([]);
    expect(compare(partnerOf(disturbed), disturbed, config).environmentWarnings).toContainEqual(
      expect.stringContaining('between paired blocks')
    );
    const code = (run: SavedResult) => comparisonExitCode(compare(partnerOf(run), run, config), true);
    expect(code(paired)).toBe(0);
    expect(code(disturbed)).toBe(2);
  });

  it('judges interleaved runs from different sessions on their own drift', () => {
    const apart = [{ file: 'a.bench.ts', runFreq: 3.6, postFreq: 3.2 }];
    const disturbed = result('c', steady, 0.2, apart);
    const other = result('d', steady, 0.2, apart);
    expect(compare(other, disturbed, config).environmentWarnings).toEqual([
      expect.stringContaining('baseline CPU calibration drifted'),
      expect.stringContaining('candidate CPU calibration drifted'),
    ]);
  });

  it.each([
    { name: 'no change', candidate: steady, flag: true, code: 0 },
    { name: 'slower without the flag', candidate: steady.map((m) => m * 1.2), flag: false, code: 0 },
    { name: 'slower', candidate: steady.map((m) => m * 1.2), flag: true, code: 1 },
    { name: 'inconclusive', candidate: scattered, flag: true, code: 2 },
    { name: 'unstable candidate', candidate: steady, drift: 0.2, flag: true, code: 2 },
  ])('exits $code for $name', ({ candidate, drift, flag, code }) => {
    const run = result('b', candidate, drift);
    const compared = compare(result('a', steady), run, config);
    expect(comparisonExitCode(compared, flag)).toBe(code);
  });
});
