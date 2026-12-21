import { PassThrough } from 'node:stream';
import type { ReadStream, WriteStream } from 'node:tty';
import { stripVTControlCharacters } from 'node:util';
import { describe, it, expect, expectTypeOf, vi } from 'vitest';
import {
  bench,
  ms,
  webgl,
  webgpu,
  defineConfig,
  type FrameProfile,
  type StepBench,
} from '../src/index.ts';
import { compare, comparisonExitCode } from '../src/compare.ts';
import { compareJson, runJson } from '../src/cli/json.ts';
import { comparisonSummary, renderCompareView } from '../src/cli/compare-view.ts';
import { openCompareScreen } from '../src/cli/compare-screen.ts';
import { renderRunView } from '../src/cli/run-view.ts';
import { frameMetrics } from '../src/frame-compare.ts';
import { frameStats } from '../src/bench/frames.ts';
import { type SavedResult, trimStats } from '../src/store.ts';

const config = defineConfig({ benchDir: '.' });

function recording(name: string, pause = false, count = 8): SavedResult {
  const frames: FrameProfile = {
    loop: 'raf',
    seed: 1,
    hz: 60,
    warmup: 30,
    frames: 180,
    metric: 'stutter',
    traces: Array.from({ length: count }, (_, i) => ({
      pair: String(i),
      intervalMs: Array.from({ length: 180 }, (_, j) => (j === 179 && pause ? 52 : 1000 / 60)),
      workMs: Array(180).fill(3),
    })),
  };
  return {
    name,
    timestamp: '',
    hardware: { runtime: 'chrome', cpu: 'test', arch: 'test', freq: 4 },
    blocks: count,
    files: [
      {
        file: 'scene',
        benchmarks: [
          {
            alias: 'flight',
            group: 0,
            baseline: false,
            gcMode: false,
            kind: 'static',
            style: { compact: false, highlight: false },
            runs: [{ name: 'flight', args: {}, stats: trimStats(frameStats(frames)) }],
          },
        ],
      },
    ],
  };
}
function profile(data: SavedResult) {
  return data.files[0].benchmarks[0].runs[0].stats!.frames!;
}
describe('frame replay', () => {
  it('aligns counters and deferred readback with the measured inputs', async () => {
    const scene: StepBench<number> = async function* () {
      const progress: number[] = [];
      const times: number[] = [];
      yield {
        input: ({ index, progress: t }) => {
          progress.push(t);
          return index + 1;
        },
        step({ index, input }) {
          expect(progress).toEqual([0, 1, 0, 0.5, 1]);
          times[index] = input * 2;
          return { triangles: input };
        },
      };
      const results = await Promise.resolve(Float64Array.from(times));
      return { snapshot: times.length, measurements: { renderGpu: ms(results) } };
    };
    const flight = bench.frames(
      'flight',
      { hz: 'uncapped', warmup: 2, samples: 3, metric: 'renderGpu' },
      scene
    );
    const stats = (await flight.run(true)).runs[0].stats!;
    expect(stats.snapshot).toBe(5);
    const trace = stats.frames!.traces[0];
    expect(trace.gpuMs).toBeUndefined();
    expect(trace.measurements).toEqual({
      triangles: { unit: 'count', values: [3, 4, 5] },
      renderGpu: { unit: 'ms', values: [6, 8, 10] },
    });
  });

  it('rejects missing results instead of shifting samples to the previous frame', async () => {
    const flight = bench.frames(
      'flight',
      { hz: 'uncapped', warmup: 0, samples: 3, metric: 'renderGpu' },
      function* () {
        yield ({ index }) => {
          if (index !== 1) return { renderGpu: ms(2) };
        };
      }
    );
    await expect(flight.run(true)).rejects.toThrow(/renderGpu once per measured sample/);
  });

  it('requires readback to cover the original step indices', async () => {
    const flight = bench.frames(
      'flight',
      { hz: 'uncapped', warmup: 2, samples: 3, metric: 'renderGpu' },
      function* () {
        yield () => {};
        return { measurements: { renderGpu: ms([1, 2, 3]) } };
      }
    );
    await expect(flight.run(true)).rejects.toThrow(/5 values including warmup for renderGpu/);
  });

  it('compares reported durations across replays with matching units', () => {
    const a = recording('before');
    const b = recording('after');
    for (const data of [a, b]) {
      profile(data).metric = 'renderGpu';
      for (const trace of profile(data).traces) {
        trace.measurements = {
          renderGpu: { unit: 'us', values: Array(180).fill(data === a ? 1000 : 2000) },
        };
      }
    }
    const result = compare(a, b, config);
    expect(compareJson(result).benches[0]).toMatchObject({
      metric: 'renderGpu',
      baselineMs: 1,
      candidateMs: 2,
      verdict: 'slower',
      candidate: { measurements: { renderGpu: { unit: 'us', p99: 2000 } } },
    });
    expect(comparisonExitCode(result, true)).toBe(1);
    for (const trace of profile(b).traces) trace.measurements!.renderGpu.unit = 'ms';
    expect(compare(a, b, config).benches[0]).toMatchObject({ kind: 'skipped' });
  });

  it('repeats the same inputs from fresh state, excluding warmup from the trace', async () => {
    const visited: number[][] = [];
    let setup = 0,
      teardown = 0;
    const flight = bench.frames<{ x: number }>(
      'flight',
      { hz: 'uncapped', stepHz: 100, seed: 17, warmup: 2, samples: 4 },
      function* ({ random }) {
        let position = random();
        const path: number[] = [];
        visited.push(path);
        setup++;
        yield {
          input: ({ index, random }) => ({ x: index + random() }),
          step({ frame, time, delta, input }) {
            expectTypeOf(input).toEqualTypeOf<{ x: number }>();
            expect(time).toBe(frame * 10);
            expect(delta).toBe(10);
            position += input.x;
            path.push(position);
            return { drawCalls: frame, memoryBytes: 20 };
          },
        };
        teardown++;
        return { snapshot: position };
      }
    );
    const first = (await flight.run(true)).runs[0].stats!;
    const second = (await flight.run(true)).runs[0].stats!;
    expect(visited[0]).toHaveLength(6);
    expect(visited[1]).toEqual(visited[0]);
    expect(first.snapshot).toBe(visited[0].at(-1));
    expect(first.snapshot).toEqual(second.snapshot);
    expect(first.frames?.inputs).toBe(second.frames?.inputs);
    expect(first.frames?.traces[0].drawCalls).toEqual([2, 3, 4, 5]);
    expect(first.frames?.traces[0].intervalMs).toHaveLength(4);
    expect(first.frames?.traces[0].workMs).toHaveLength(4);
    expect([setup, teardown]).toEqual([2, 2]);
  });

  it('paces live steps and distinguishes callback limits from slow frames', async () => {
    let stamp = 0,
      callbacks = 0,
      slowCallbacks = 0,
      rate = 120;
    let gap: (() => number) | undefined;
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('document', new EventTarget());
    vi.stubGlobal('innerWidth', 800);
    vi.stubGlobal('innerHeight', 600);
    vi.stubGlobal('devicePixelRatio', 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      queueMicrotask(() => {
        callbacks++;
        stamp += gap ? gap() : 1000 / (callbacks <= slowCallbacks ? 60 : rate);
        // A late timestamp at startup must not shift the inferred native rate.
        callback(callbacks === 2 ? stamp + 1 : stamp);
      });
      return 1;
    });
    const record = async (hz?: number, slow = false, during?: () => number) => {
      gap = undefined;
      const trial = bench.frames('flight', { samples: 12, warmup: 2, gc: false, hz }, function* () {
        gap = during;
        yield ({ delta }) => {
          if (slow) stamp += 1000 / 120;
          return { memoryBytes: delta };
        };
      });
      const { stats } = (await trial.run(true, { now: () => stamp * 1e6 })).runs[0];
      const data = recording('test');
      data.files[0].benchmarks[0].runs[0].stats = trimStats(stats!);
      return runJson(data, config, false).benches[0];
    };
    try {
      const native = await record();
      expect(native.frames?.hz).toBe(120);
      expect(native.frames?.summary).toMatchObject({ fps: expect.closeTo(120) });
      const paced = await record(30);
      expect(paced.status).toBe('passed');
      expect(paced.frames?.summary).toMatchObject({ fps: expect.closeTo(30) });
      expect(paced.frames?.traces[0].memoryBytes).toEqual(Array(12).fill(1000 / 30));
      await expect(record(80)).rejects.toThrow('uneven spacing');
      await expect(record(240)).rejects.toThrow('240 Hz target exceeds observed 120 Hz');
      // A brief slowdown in the first idle sample should not reject a valid target.
      slowCallbacks = callbacks + 20;
      expect((await record(120)).status).toBe('passed');
      expect((await record(120, true)).message).toContain('replay cadence');

      const jitter = await record(60, false, () => 1000 / 120 + (callbacks % 2 ? 4.5 : -4.5));
      expect(jitter.frames?.summary).toMatchObject({ fps: expect.closeTo(60), longGaps: 0 });

      rate = 60;
      const faster = await record(30, false, () => 1000 / 120);
      expect(faster.frames?.summary).toMatchObject({ fps: expect.closeTo(30), longGaps: 0 });
      await expect(record(58)).rejects.toThrow('uneven spacing');
      await expect(record(61)).rejects.toThrow('exceeds');
      rate = 59.94;
      const seen: number[] = [];
      const flight = bench.frames(
        'stall',
        { hz: 30, warmup: 0, samples: 600, gc: false },
        function* () {
          yield ({ time, index: input }) => {
            expect(time).toBe(input * (1000 / 30));
            seen.push(input);
            if (input === 1) stamp += (4 * 1000) / rate;
          };
        }
      );
      const { stats } = (await flight.run(true, { now: () => stamp * 1e6 })).runs[0];
      expect(seen).toEqual(Array.from({ length: 600 }, (_, i) => i));
      const gaps = stats!.frames!.traces[0].intervalMs;
      // Five refresh slots late leaves one slot before the next scheduled presentation.
      expect(gaps[1]).toBeCloseTo(5000 / rate);
      expect(gaps[2]).toBeCloseTo(1000 / rate);
      expect(gaps.filter((g) => g > 50)).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('compares replay inputs in the order the step observes them', async () => {
    async function record(actions: string[]) {
      const data = recording('test');
      const trial = bench.frames<Set<string>>(
        'actions',
        { hz: 'uncapped', warmup: 0, samples: 2, gc: false },
        function* () {
          yield {
            input: () => new Set(actions),
            step({ input }) {
              expect([...input]).toEqual(actions);
            },
          };
        }
      );
      const { stats } = (await trial.run(true)).runs[0];
      data.files[0].benchmarks[0].runs[0].stats = trimStats(stats!);
      return data;
    }
    const a = await record(['up', 'shoot']);
    const b = await record(['shoot', 'up']);
    expect(compare(a, b, config).benches[0]).toMatchObject({
      kind: 'skipped',
      reason: expect.stringContaining('inputs'),
    });
  });

  it('rejects a separate simulation rate for a live replay', async () => {
    const trial = bench.frames('flight', { hz: 60, stepHz: 120 }, function* () {
      yield () => {};
    });
    await expect(trial.run(true)).rejects.toThrow("stepHz requires hz: 'uncapped'");
  });

  it('rejects uncapped GPU scenes before warmup and still tears down the scene', async () => {
    const step = vi.fn();
    const dispose = vi.fn();
    for (const scene of [webgl({} as WebGL2RenderingContext, step), webgpu.compute(step)]) {
      const trial = bench.frames('render', { hz: 'uncapped' }, function* () {
        try {
          yield scene;
        } finally {
          dispose();
        }
      });
      await expect(trial.run(true)).rejects.toThrow('synchronous CPU step');
    }
    expect(step).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it.each(['gpu', 'stutter'] as const)('requires live pacing for %s', async (metric) => {
    const trial = bench.frames('flight', { metric, hz: 'uncapped' }, function* () {
      yield () => {};
    });
    await expect(trial.run(true)).rejects.toThrow('requires live frames');
  });

  it('runs uncapped steps together and reports CPU budget overruns', async () => {
    let ns = 0;
    const events: number[] = [];
    const trial = bench.frames(
      'flight',
      { samples: 3, warmup: 0, hz: 'uncapped', metric: 'interval', stepHz: 100, gc: false },
      function* () {
        yield ({ frame }) => {
          events.push(frame);
          if (!frame) queueMicrotask(() => events.push(-1));
          ns += frame === 2 ? 20000000 : 2000000;
        };
      }
    );
    const { stats } = (await trial.run(true, { now: () => ns })).runs[0];
    expect(events).toEqual([0, 1, 2, -1]);
    const data = recording('test');
    data.files[0].benchmarks[0].runs[0].stats = trimStats(stats!);
    const row = runJson(data, config, false).benches[0];
    expect(row.frames?.traces[0].elapsedMs).toBe(24);
    expect(row.frames?.summary).toMatchObject({
      stepsPerSecond: 125,
      workOverBudget: 1 / 3,
      longGaps: null,
      excessMsPerRun: null,
    });
    expect(row.problem).not.toBe('cadence');
  });

  it('uses the calibrated clock and flags shifts without batching the replay', async () => {
    let ns = 0;
    const trial = bench.frames(
      'clock',
      { hz: 'uncapped', samples: 30, warmup: 2, gc: false },
      function* () {
        yield ({ frame }) => {
          ns += frame < 22 ? 2000 : 10000;
        };
      }
    );
    const stats = (await trial.run(true, { now: () => ns, batch_floor: 5000 })).runs[0].stats!;
    expect(stats.clockFloor).toBe(5000);
    expect(stats.timingShift).toBe(true);
    expect(stats.gc).toBeUndefined();
    expect(stats.ticks).toBe(30);
    expect(stats.frames!.traces[0].workMs).toEqual([
      ...Array(20).fill(0.002),
      ...Array(10).fill(0.01),
    ]);
  });

  it('keeps GC observation consistent between replays', async () => {
    const a = recording('before'),
      b = recording('after');
    for (const result of [a, b]) {
      const trial = bench.frames(
        'flight',
        { hz: 'uncapped', warmup: 3, samples: 5, gc: result === a },
        function* () {
          yield () => {};
        }
      );
      const run = (await trial.run(true)).runs[0];
      result.files[0].benchmarks[0].runs[0].stats = trimStats(run.stats!);
    }
    expect(a.files[0].benchmarks[0].runs[0].stats?.gc).toMatchObject({ iterations: 5 });
    expect(compare(a, b, config).benches[0]).toMatchObject({
      kind: 'skipped',
      reason: expect.stringContaining('GC observation'),
    });
  });

  it('cleans up a failed step and reports the failure', async () => {
    let closed = false;
    const trial = bench.frames('oops', { warmup: 0, samples: 1 }, function* () {
      try {
        yield () => {
          throw Error('bad scene');
        };
      } finally {
        closed = true;
      }
    });
    await expect(trial.run(true)).rejects.toThrow('bad scene');
    expect(closed).toBe(true);
  });

  it('checks saved baseline replays and flags incomplete output history', () => {
    const a = recording('before');
    const b = recording('after', true);
    const baseline = a.files[0].benchmarks[0].runs[0].stats!;
    const candidate = b.files[0].benchmarks[0].runs[0].stats!;
    baseline.snapshot = candidate.snapshot = [10];
    candidate.snapshotVariants = [];
    expect(compare(a, b, config).benches[0]).toMatchObject({
      kind: 'skipped',
      reason: expect.stringContaining('first replay output'),
    });
    baseline.snapshotVariants = [[10.16]];
    expect(compare(a, b, { ...config, snapshotTolerance: 0.01 }).benches[0]).toMatchObject({
      kind: 'changed',
    });
    expect(compare(a, b, { ...config, snapshotTolerance: 0.02 }).benches[0]).toMatchObject({
      verdict: 'slower',
    });
  });

  it('distinguishes zero stutter from an unresolved replay window', () => {
    const a = recording('before');
    const b = recording('after');
    const trace = profile(b).traces[0];
    trace.intervalMs[0] = 0;
    expect(compare(a, b, config).benches[0]).toMatchObject({ verdict: 'neutral' });

    trace.intervalMs.fill(0);
    expect(runJson(b, config, false).benches[0]).toMatchObject({
      status: 'warning',
      problem: 'invalid-timing',
      frames: { summary: { fps: null, longGaps: null, excessMsPerRun: null } },
    });
    const screen = renderRunView(b, config, { columns: 80, rows: 24, colors: false, selected: 0 });
    expect(screen.lines.join('\n')).toContain('Frame intervals unavailable');
    const result = compare(a, b, config);
    expect(result.benches[0]).toMatchObject({
      kind: 'skipped',
      reason: expect.stringContaining('unresolved frame intervals'),
    });
    expect(comparisonExitCode(result, true)).toBe(2);
    trace.intervalMs.fill(1000 / 60);
    trace.elapsedMs = 0;
    expect(compare(a, b, config).benches[0]).toMatchObject({ kind: 'skipped' });
  });

  it('skips saved replays with unverifiable arguments', () => {
    const a = recording('before');
    const b = recording('after');
    a.files[0].benchmarks[0].runs[0].args = { size: 1000 };
    b.files[0].benchmarks[0].runs[0].args = { size: 200 };
    expect(compare(a, b, config).benches[0]).toMatchObject({
      kind: 'skipped',
      reason: expect.stringContaining('arguments'),
    });
  });

  it('fits CPU and GPU summaries above the frame chart at wide and narrow widths', () => {
    const data = recording('flight', true);
    for (const trace of profile(data).traces) {
      trace.gpuMs = Array(180).fill(2.5);
      trace.gpuMs.fill(7, 176);
      trace.drawCalls = Array(180).fill(12);
    }
    for (const [columns, rows] of [
      [98, 24],
      [80, 24],
      [40, 32],
    ]) {
      const screen = renderRunView(data, config, { columns, rows, colors: false, selected: 0 });
      const text = screen.lines.join('\n');
      expect(text).toMatch(/frame flight +[\d.]+ fps/);
      expect(text).toMatch(/avg +16.86 ms +p95 +16.67 ms/);
      expect(text).toMatch(/p50 +16.67 ms +p99 +16.67 ms/);
      expect(text).toMatch(/CPU +avg +3\.00 ms +p99 +3\.00 ms/);
      expect(text).toMatch(/GPU +avg +2\.60 ms +p99 +7\.00 ms/);
      expect(text.indexOf('GPU')).toBeLessThan(text.indexOf('#1'));
      expect(text).toMatch(/long +8 \(0\.56%\)/);
      expect(text).toContain('stutter  35.33 ms/run');
      if (columns === 98) {
        expect(text).toMatch(/p95 +16\.67 ms +long +8 \(0\.56%\) +CPU/);
        expect(text).toMatch(/p99 +16\.67 ms +stutter +35\.33 ms\/run +GPU/);
      }
      expect(text).not.toMatch(/180 frames|Frame time|█ Frame|fps target/);
      expect(text).toMatch(/16\.67 ms ┼/);
      expect(screen.lines.filter((line) => /[│┼]/.test(line))).toHaveLength(5);
      expect(text).toMatch(/#1 +.*#180 *$/m);
      expect(text).not.toMatch(/slowest frame|CPU time|GPU time|avg draws|focus/);
      expect(text).not.toContain('\x1b');
      expect(screen.maxDetailOffset).toBe(0);
    }
  });

  it('overlays CPU and GPU peaks from zero on the frame scale', () => {
    const data = recording('flight', false, 1);
    const trace = profile(data).traces[0];
    trace.workMs.fill(10);
    trace.gpuMs = Array(180).fill(1000 / 150);
    const screen = renderRunView(data, config, { columns: 98, rows: 24, colors: false, selected: 0 });
    const chart = screen.lines.filter((line) => /[│┼]/.test(line));
    expect(chart.map((line) => line.trimEnd().at(-1))).toEqual(['│', '█', '█', '▒', '▓']);
  });

  it('labels uncapped throughput in steps per second without a frame target', () => {
    const data = recording('simulation');
    profile(data).loop = 'uncapped';
    profile(data).metric = 'work';
    const screen = renderRunView(data, config, { columns: 80, rows: 24, colors: false, selected: 0 });
    const text = screen.lines.join('\n');
    expect(text).toMatch(/frame flight +60\.0 steps\/s/);
    expect(text).toMatch(/CPU +avg +3\.00 ms/);
    expect(text).toMatch(/budget +16.67 ms/);
    expect(text).toContain('CPU over 0%');
    expect(text).not.toMatch(/GPU|fps|target|┼|stutter|long frames/);
  });

  it('keeps the final hitch visible even when p99 misses it', () => {
    const a = recording('before');
    const b = recording('after', true);
    const out = runJson(b, config, true).benches[0].frames!;
    expect(out.summary).toMatchObject({ longGaps: 8, worst: { block: 1, frame: 180 } });
    expect(out.summary.intervalMs.p99).toBeCloseTo(1000 / 60);
    expect(out.traces[0].intervalMs.at(-1)).toBe(52);
    const comparison = compare(a, b, config);
    const row = compareJson(comparison).benches[0];
    expect(row).toMatchObject({
      verdict: 'slower',
      paired: true,
      p: 2 / 256,
      change: null,
      differenceMs: expect.closeTo(52 - 1000 / 60),
    });
    expect(comparisonExitCode(comparison, true)).toBe(1);
    expect(comparisonSummary(comparison)).toBe('stutter per run +35.33 ms ✦ slower');
    const view = renderCompareView(comparison, config, {
      columns: 100,
      rows: 12,
      colors: false,
      selected: 0,
    });
    const screen = view.lines.join('\n');
    expect(screen).toMatch(/stutter +0\.00 ms +35\.33 ms +\+35\.33 ms +slower/);
    expect(screen).toContain('8 pairs ✦ p 0.008');
    expect(screen).toMatch(/^ +peak +fps +long frames/m);
    expect(screen).toMatch(/baseline +[▁-▇]+ +16\.67 ms +60\.00 +0 \(0%\)/);
    expect(screen).toMatch(/candidate +[▁-▇]+█ +52\.00 ms +[\d.]+ +8 \(0\.56%\)/);
    expect(screen.match(/baseline +[▁-█]/g)).toHaveLength(1);
    expect(view.maxDetailOffset).toBe(0);
  });

  it('cycles through verdicts for the selected frame benchmark without changing CI', async () => {
    const a = recording('before');
    const b = recording('after');
    for (const data of [a, b]) {
      profile(data).metric = 'gpu';
      for (const trace of profile(data).traces) {
        trace.gpuMs = Array(180).fill(data === a ? 1 : 2);
        trace.workMs.fill(data === a ? 3 : 1.5);
      }
      const partial = profile(recording('partial'));
      partial.traces[data === a ? 0 : 1].intervalMs[90] = 52;
      partial.traces[0].cpuRate = data === a ? 1 : 0.75;
      if (data === a) {
        for (const trace of partial.traces) trace.gpuMs = Array(180).fill(1);
      }
      data.files[0].benchmarks[0].runs.push({
        name: 'partial',
        args: {},
        stats: trimStats(frameStats(partial)),
      });
    }
    const result = compare(a, b, config);
    const original = compareJson(result);
    const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode: vi.fn() });
    const output = Object.assign(new PassThrough(), { columns: 90, rows: 18 });
    let screen = '';
    output.on('data', (chunk) => {
      screen = stripVTControlCharacters(String(chunk));
    });
    const closed = openCompareScreen(
      result,
      config,
      input as unknown as ReadStream,
      output as unknown as WriteStream
    );
    try {
      expect(screen).toContain('↑↓ bench   ←→ metric');
      expect(screen).toMatch(/GPU +1\.00 ms +2\.00 ms +\+100\.0% +slower/);
      input.write('\x1b[C');
      expect(screen).toMatch(/flight +stutter +0\.00 ms +0\.00 ms +0\.00 ms +neutral/);
      expect(screen).toContain('8 pairs ✦ equivalence p 0.004');
      input.write('\x1b[C');
      expect(screen).toContain('avg frame time');
      input.write('\x1b[C');
      expect(screen).toMatch(/CPU +3\.00 ms +1\.50 ms +-50\.0% +faster/);
      expect(screen).toContain('flight ✦ CPU mean of medians');
      expect(screen).toContain('1 faster');
      expect(screen).toContain('8 pairs ✦ p 0.008');
      input.write('\x1b[C');
      expect(screen).toContain('flight ✦ GPU mean of medians');
      input.write('\x1b[D');
      output.emit('resize');
      expect(screen).toContain('flight ✦ CPU mean of medians');
      input.write('\x1b[B');
      expect(screen).toContain('partial ✦ stutter per run');
      expect(screen).toContain('too much variation');
      expect(screen).toContain('CPU calibration varied');
      input.write('\x1b[D');
      expect(screen).toContain('partial ✦ CPU mean of medians');
      expect(screen).not.toContain('too much variation');
      expect(screen).toContain('CPU calibration varied');
      input.write('\x1b[A');
      expect(screen).toContain('flight ✦ CPU mean of medians');
    } finally {
      input.write('q');
      await closed;
    }
    expect(compareJson(result)).toEqual(original);
    expect(comparisonExitCode(result, true)).toBe(1);
  });

  it('shows the selected timing and warnings even on narrow terminals', () => {
    const a = recording('before');
    const b = recording('after', true);
    for (const run of [a, b]) {
      profile(run).metric = 'gpu';
      for (const trace of profile(run).traces) trace.gpuMs = Array(180).fill(2);
    }
    const result = compare(a, b, config);
    const bench = result.benches[0];
    if (bench.kind !== 'frames') throw new Error('expected a frame comparison');
    bench.warnings.push('candidate ✦ GPU timings shifted during sampling', 'CPU calibration varied');
    for (const [columns, rows] of [
      [80, 16],
      [40, 24],
    ]) {
      const view = renderCompareView(result, config, { columns, rows, colors: false, selected: 0 });
      const screen = view.lines.join('\n');
      expect(screen).toContain('⚠ candidate ✦ GPU timings');
      expect(screen).toMatch(/^ +p99/m);
      expect(screen).toContain('GPU mean of medians');
      expect(screen).toMatch(/candidate +█+ +2\.00 ms/);
      expect(screen).toContain('8 (0.56%)');
      expect(screen).not.toMatch(/CPU avg|GPU avg|p50|p95/);
      expect(screen).not.toContain('…');
      expect(screen).not.toContain('\x1b');
      expect(view.maxDetailOffset).toBe(0);
    }
  });

  it('shows sub-millisecond CPU comparisons and uncapped throughput without a target line', () => {
    const before = recording('before');
    const after = recording('after');
    for (const data of [before, after]) {
      const frames = profile(data);
      frames.loop = 'uncapped';
      frames.metric = 'work';
      for (const trace of frames.traces) {
        delete trace.pair;
        trace.workMs.fill(data === before ? 0.002 : 0.003);
        trace.intervalMs.fill(0.004);
      }
    }
    const comparison = compare(before, after, config);
    const primary = comparison.benches[0];
    if (primary.kind !== 'frames') throw new Error('expected a frame comparison');
    const metrics = frameMetrics(primary, config);
    expect(metrics.map((m) => m.baseline.metric)).toEqual(['interval', 'work']);
    expect(comparisonSummary({ ...comparison, benches: [metrics[0]] })).toContain('avg step time');
    const screen = renderCompareView(comparison, config, {
      columns: 98,
      rows: 24,
      colors: false,
      selected: 0,
    }).lines.join('\n');
    expect(screen).toMatch(/CPU +2\.00 µs +3\.00 µs +\+50\.0%/);
    expect(screen).toContain('8 + 8 independent runs');
    expect(screen).toMatch(/^ +p99 +steps\/s +CPU over budget/m);
    expect(screen.match(/250000\.0/g)).toHaveLength(2);
    expect(screen).not.toMatch(/GPU|fps|┼/);
  });

  it.each(['work', 'gpu'] as const)('labels the mean of replay medians for %s', (metric) => {
    const a = recording('before');
    const b = recording('after');
    for (const run of [a, b]) {
      const frames = profile(run);
      frames.metric = metric;
      frames.traces.forEach((trace, i) => {
        trace[metric === 'gpu' ? 'gpuMs' : 'workMs'] = Array(180).fill(run === b && i === 7 ? 9 : 1);
      });
    }
    const result = compare(a, b, config);
    expect(compareJson(result).benches[0]).toMatchObject({ baselineMs: 1, candidateMs: 2 });
    const screen = renderCompareView(result, config, {
      columns: 100,
      rows: 32,
      colors: false,
      selected: 0,
    }).lines.join('\n');
    const label = metric === 'gpu' ? 'GPU' : 'CPU';
    expect(screen).toContain(label + ' mean of medians');
    expect(screen).toMatch(new RegExp(label + ' +1\\.00 ms +2\\.00 ms +\\+100\\.0%'));
  });

  it('requires evidence of a small effect to call a frame comparison neutral', () => {
    const a = recording('before'),
      b = recording('after');
    profile(a).metric = profile(b).metric = 'work';
    for (const [i, t] of profile(a).traces.entries()) {
      t.workMs.fill(i % 2 ? 3 : 1);
      profile(b).traces[i].workMs.fill(i % 2 ? 1 : 3);
    }
    const compareRuns = () => compare(a, b, config);
    const noisy = compareRuns();
    expect(compareJson(noisy)).toMatchObject({
      outcome: 'incomplete',
      benches: [{ verdict: 'inconclusive', p: 1, change: 0, marginMs: 0.1, paired: true }],
    });
    expect(comparisonExitCode(noisy, true)).toBe(2);
    expect(
      renderCompareView(noisy, config, {
        columns: 100,
        rows: 32,
        selected: 0,
        colors: false,
      }).lines.join('\n')
    ).toContain('too much variation');

    // Equal motion within a pair cancels. Independent runs retain that uncertainty.
    for (const [i, t] of profile(b).traces.entries()) t.workMs.fill((i % 2 ? 3 : 1) + 0.01);
    expect(compareJson(compareRuns())).toMatchObject({
      outcome: 'passed',
      benches: [{ verdict: 'neutral', equivalenceP: 1 / 256, paired: true }],
    });
    for (const t of profile(b).traces) delete t.pair;
    expect(compareRuns().benches[0]).toMatchObject({ verdict: 'inconclusive', paired: false });
    for (const t of profile(a).traces) t.workMs.fill(2);
    for (const t of profile(b).traces) t.workMs.fill(2.01);
    expect(compareRuns().benches[0]).toMatchObject({ verdict: 'neutral', paired: false });
  });

  it('compares stutter against a fraction of one frame even with a zero baseline', () => {
    const a = recording('before'),
      b = recording('after');
    profile(b).traces[0].intervalMs[10] = 30;
    const result = compare(a, b, config);
    expect(result.benches[0]).toMatchObject({
      verdict: 'inconclusive',
      change: null,
      marginMs: expect.closeTo((1000 / 60) * config.minDelta),
    });
    profile(b).traces[0].intervalMs[10] = 1000 / 60;
    expect(compare(a, b, config).benches[0]).toMatchObject({
      verdict: 'neutral',
      equivalenceP: 1 / 256,
    });
  });

  it('reports a slow replay alongside a valid comparison', () => {
    const a = recording('before'),
      b = recording('after', true);
    for (const run of [a, b]) {
      profile(run).hz = 120;
      for (const trace of profile(run).traces) trace.idleHz = 120;
    }
    expect(compareJson(compare(a, b, config)).benches[0]).toMatchObject({
      verdict: 'slower',
      warnings: [expect.stringContaining('replay cadence differs from the 120 Hz target')],
    });
  });

  it('compares CPU probes within pairs and keeps the measured verdict', () => {
    const a = recording('before'),
      b = recording('after', true);
    for (const run of [a, b])
      profile(run).traces.forEach((trace, i) => (trace.cpuRate = i === 0 ? 2 : 1));
    expect(runJson(a, config, true).benches[0].message).toContain('CPU calibration');
    expect(compare(a, b, config).benches[0]).toMatchObject({ warnings: [], verdict: 'slower' });
    profile(b).traces[0].cpuRate = 1;
    expect(compare(a, b, config).benches[0]).toMatchObject({
      warnings: [expect.stringContaining('paired replays')],
      verdict: 'slower',
    });
    for (const t of profile(b).traces) delete t.pair;
    expect(compare(a, b, config).benches[0]).toMatchObject({
      warnings: [expect.stringContaining('across replays')],
      verdict: 'slower',
    });
  });

  it('uses paired CPU evidence for reports and CI even with stable file probes', () => {
    const a = recording('before');
    const b = recording('after');
    const freqs = [{ file: 'scene', runFreq: 4, postFreq: 4 }];
    a.environment = b.environment = { freqs, paired: freqs };
    for (const data of [a, b])
      profile(data).traces.forEach((t, i) => {
        t.cpuRate = t.pairedCpuRate = i === 0 ? 0.75 : 1;
      });
    expect(runJson(b, config, true).environment).toMatchObject({ stable: true, pairedDrift: 0 });
    expect(runJson(b, config, true).benches[0].status).toBe('passed');
    expect(comparisonExitCode(compare(a, b, config), true)).toBe(0);

    profile(a).traces[0].cpuRate = profile(b).traces[0].pairedCpuRate = 1;
    const saved = runJson(b, config, true);
    expect(saved.environment).toMatchObject({ stable: false, pairedDrift: expect.closeTo(2 / 7) });
    expect(saved.benches[0].message).toContain('28.6% between paired replays');
    // A comparison can recover both readings from older files with only one rate per trace.
    for (const data of [a, b]) for (const trace of profile(data).traces) delete trace.pairedCpuRate;
    const result = compare(a, b, config);
    expect(result.benches[0]).toMatchObject({
      verdict: 'neutral',
      warnings: [expect.stringContaining('28.6% between paired replays')],
    });
    expect(comparisonExitCode(result, false)).toBe(0);
    expect(comparisonExitCode(result, true)).toBe(2);
  });

  it('skips saved uncapped GPU runs even when both recordings match', () => {
    const a = recording('before');
    const b = recording('after');
    for (const data of [a, b]) {
      Object.assign(profile(data), { loop: 'uncapped', metric: 'interval', renderer: 'WebGPU' });
    }
    expect(compare(a, b, config).benches[0]).toMatchObject({
      kind: 'skipped',
      reason: expect.stringContaining('Uncapped GPU'),
    });
  });

  it('skips different render sizes even with the same browser viewport', () => {
    const a = recording('before'),
      b = recording('after');
    for (const run of [a, b]) profile(run).viewport = [1280, 720, 1];
    profile(a).renderSizes = [[0, 1024, 1024]];
    profile(b).renderSizes = [
      [0, 1024, 1024],
      [4, 256, 256],
    ];
    expect(compare(a, b, config).benches[0]).toMatchObject({
      kind: 'skipped',
      reason: expect.stringContaining('renderSizes'),
    });
  });

  it('judges GPU time even when callback cadence is identical', () => {
    const a = recording('before');
    const b = recording('after');
    for (const r of [a, b]) {
      const p = profile(r);
      p.metric = 'gpu';
      for (const t of p.traces) t.gpuMs = Array(180).fill(r === a ? 1 : 2);
    }
    expect(compare(a, b, config).benches[0]).toMatchObject({ verdict: 'slower', change: 1 });
    profile(a).traces[0].gpuMs![10] = 5000;
    expect(compare(a, b, config).benches[0]).toMatchObject({ verdict: 'slower', change: 1 });
    for (const t of profile(b).traces) delete t.pair;
    expect(compare(a, b, config).benches[0]).toMatchObject({
      paired: false,
      verdict: 'slower',
      p: 2 / 12870,
    });
    delete profile(b).traces[0].gpuMs;
    expect(compare(a, b, config).benches[0]).toMatchObject({ kind: 'skipped' });
  });

  it('never treats missing interleaved pairs as independent runs', () => {
    const a = recording('before');
    const b = recording('after', true);
    const freqs = [{ file: 'scene', runFreq: 4, postFreq: 4 }];
    a.environment = b.environment = { freqs, paired: freqs };
    for (const t of profile(b).traces) delete t.pair;
    expect(compare(a, b, config).benches[0]).toMatchObject({
      kind: 'skipped',
      reason: expect.stringContaining('matched frame replays'),
    });
  });

  it('rejects different inputs and counts runs instead of frames', () => {
    const a = recording('a', false, 2);
    const b = recording('b', true, 2);
    expect(compare(a, b, config).benches[0]).toMatchObject({ verdict: 'inconclusive' });
    profile(b).inputs = 'different';
    expect(compare(a, b, config).benches[0]).toMatchObject({
      kind: 'skipped',
      reason: expect.stringContaining('inputs'),
    });
  });
});
