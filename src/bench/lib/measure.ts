import { planFrames, captureFrames, rejectUncappedGpu } from '../frames.ts';
import {
  milliseconds,
  collectMeasurements,
  planSteps,
  type StepYield,
  type StepResult,
  type Resume,
} from '../measurements.ts';
import { sampleStats, summarizeSorted } from '../../stats.ts';
import type {
  GeneratorBench,
  MeasureOptions,
  OptimizationSample,
  OptimizationTier,
  Snapshot,
  Stats,
} from '../types.ts';
import {
  AsyncFunction,
  do_not_optimize,
  dollar_vm,
  kind,
  never_optimize,
  now as runtimeNow,
} from './runtime.ts';
import { argumentDigest, toSnapshot } from './snapshot.ts';
import { batchSize, defaults } from './constants.ts';
import { calibrateClock, clockWarning } from './clock.ts';
import { createWarmup, isWarmupDone, recordWarmup, samplingShift } from './warmup.ts';
import { memoryPass } from './memory.ts';
import { freshShader, gpuScope, gpuPass, meterAllocations, type TimedPass } from './gpu.ts';
import { GcObservation, GcScope } from './gc.ts';
import { optimization, optimizationClock } from './optimization.ts';

/** Let await resolve objects and functions, including thenables from other realms. */
function canBeThenable(value: unknown): boolean {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

/** Range and median of the per-sample values, sorted in place. */
function summarize(values: Float64Array): { min: number; max: number; p50: number } {
  const { min, max, p50 } = summarizeSorted(values.sort());
  return { min, max, p50 };
}

/**
 * Sample storage for one block. A typed array keeps timings off the JS heap,
 * so it neither allocates while sampling nor adds to the GC work being
 * observed. Sampling stops at capacity instead of growing.
 */
function createSamples(maxSamples: number): Float64Array {
  return new Float64Array(Math.max(0, Math.ceil(maxSamples)));
}

/**
 * Sorts the first `count` samples in place and derives the headline stats.
 * The saved samples are copied out as a plain array once, at the boundary.
 */
function summarizeSamples(samples: Float64Array, count: number, tolerance: number) {
  const window = samples.subarray(0, count);
  const timingShift = samplingShift(window, tolerance);
  return { timingShift, ...sampleStats(window) };
}

/**
 * Measure the performance of `f`. A generator goes through
 * {@link benchGenerator}, which unwraps the function it yields for
 * {@link benchFn}.
 */
export function measure(gen: GeneratorBench, opts?: MeasureOptions): Promise<Stats>;
export function measure(f: (...args: any[]) => any, opts?: MeasureOptions): Promise<Stats>;
export async function measure(f: (...args: any[]) => any, opts: MeasureOptions = {}): Promise<Stats> {
  const k = kind(f);
  if (opts.$frames && k !== 'yield')
    throw new TypeError('Expected a generator for a frame benchmark');
  if (!k) throw new TypeError('expected generator or one-shot function');
  let argsDigest: string | null | undefined;
  if (opts.args && !opts.$frames) {
    try {
      argsDigest = argumentDigest(opts.args);
    } catch {
      // Opaque values can be timed but cannot establish a comparable workload.
      argsDigest = null;
    }
  }
  const stats = await (k === 'yield' ? benchGenerator(f, opts) : benchFn(f, opts));
  if (argsDigest !== undefined) stats.argsDigest = argsDigest;
  return stats;
}

function samplingOptions(options: MeasureOptions) {
  const opts: any = { ...options };
  defaults(
    opts,
    (opts.now ?? runtimeNow) === runtimeNow && opts.batch_threshold === undefined
      ? calibrateClock()
      : undefined
  );
  return opts;
}

async function resumeGenerator(g: Generator | AsyncGenerator, first?: unknown, snapshot?: Snapshot) {
  const end = await g.next(first);
  if (!end.done) throw new TypeError('expected generator to yield once');
  const result: StepResult | undefined = end.value;
  if (result !== undefined) {
    if (
      !result ||
      typeof result !== 'object' ||
      (!Object.hasOwn(result, 'snapshot') && !Object.hasOwn(result, 'measurements')) ||
      Object.keys(result).some((key) => key !== 'snapshot' && key !== 'measurements')
    )
      throw new TypeError(
        'Return { snapshot: value } or { measurements } from a benchmark generator'
      );
    if (Object.hasOwn(result, 'snapshot')) {
      if (snapshot !== undefined)
        throw new TypeError('expected one snapshot source, not both a hook and a generator return');
      if (result.snapshot === undefined)
        throw new TypeError('expected a value to snapshot, got undefined');
      snapshot = toSnapshot(result.snapshot);
    }
  }
  return { snapshot, measurements: result?.measurements };
}

/** A renderer owns submission and resolves its timestamps after the last sample. */
async function reportedGpu(
  work: StepYield<unknown>,
  plan: ReturnType<typeof planSteps>,
  options: MeasureOptions,
  resume: Resume
): Promise<Stats> {
  const {
    metric,
    samples,
    warmup,
    state: { seed },
  } = plan;
  const { step, input } = typeof work === 'function' ? { step: work } : work;
  if (!metric) throw new TypeError('Set metric to the reported GPU duration name');
  if (options.batch) throw new TypeError('GPU measurements require one submission per sample');
  const { steps, inputs } = plan.prepare(input);
  const data = collectMeasurements(samples, warmup);
  for (const sample of steps) data.add(sample.index, step(sample));
  const { snapshot, measurements: columns } = await resume();
  const measurements = data.finish(columns, metric)!;
  const { unit, values } = measurements[metric];
  const scale = milliseconds(unit)! * 1e6;
  const times = Float64Array.from(values, (value) => value * scale);
  return {
    kind: 'gpu',
    debug: '',
    ticks: samples,
    measurements,
    ...summarizeSamples(times, samples, options.warmup_tolerance!),
    plan: {
      clock: 'gpu',
      reported: { metric, warmup, seed, inputs },
      batch: false,
      batch_samples: 1,
      batch_unroll: 1,
      samples,
    },
    ...(snapshot !== undefined ? { snapshot } : {}),
  };
}

/**
 * Benchmark adapter for generator functions.
 *
 * CPU generators receive their first untimed result. Step generators
 * resolve pending measurements once the last submission is complete.
 */
async function benchGenerator(gen: (...args: any[]) => any, opts: any = {}): Promise<Stats> {
  const replay = opts.$frames && (await planFrames(opts.$frames, opts));
  const plan = opts.$gpu ? planSteps(opts.$gpuOptions) : replay?.plan;
  const gpu = gpuScope(!!replay);
  const device = opts.$gpu ? await gpu.get() : undefined;
  // Setup builds what the pass holds, the pass itself may grow it
  const meter = device ? meterAllocations(device) : undefined;
  const ctx: Record<string, unknown> = {
    get(name: string) {
      return opts.args?.[name];
    },
    fresh: freshShader,
    ...plan?.state,
  };
  // GPU benches have a device ready. Other supported modes request it lazily.
  if (device) ctx.device = device;
  if (replay?.profile.loop === 'uncapped')
    Object.defineProperty(ctx, 'gpu', { get: rejectUncappedGpu });
  else Object.defineProperty(ctx, 'gpu', { get: gpu.get, enumerable: true });

  let g;
  try {
    g = gen(ctx);
    const resume = resumeGenerator.bind(null, g);
    async function finish(stats: Stats, first?: unknown, hook?: Snapshot) {
      const { snapshot, measurements } = await resume(first, hook);
      if (measurements !== undefined) throw new TypeError('Measurements require a frame or GPU step');
      if (snapshot !== undefined) stats.snapshot = snapshot;
      return stats;
    }
    const n = await g.next();
    if (replay) {
      if (n.done) throw new TypeError('Expected a frame step');
      return await captureFrames(replay, n.value, samplingOptions(opts), gpu, resume);
    }

    const work = n.value;
    if (work && typeof work === 'object' && ('time' in work || 'manual' in work))
      throw new TypeError(
        device
          ? 'Custom timers are unsupported. Yield a compute or render pass.'
          : 'Custom timers are unsupported. Yield the function to measure.'
      );
    if (device && meter) {
      if (!n.done && (typeof work === 'function' || typeof work?.step === 'function')) {
        meter.stop();
        return await reportedGpu(work, plan, samplingOptions(opts), resume);
      }
      if (
        ['samples', 'warmup', 'seed', 'metric'].some((key) => opts.$gpuOptions?.[key] !== undefined)
      )
        throw new TypeError('Yield a step to configure reported GPU measurements');
      if (
        n.done ||
        !(typeof work?.compute === 'function' || (work?.render && typeof work.draw === 'function'))
      )
        throw new TypeError('expected a GPU bench to yield { compute } or { render, draw }');

      const resident = meter.bytes();
      const pass = gpuPass(device, work);
      const harness = meter.bytes() - resident;
      let stats: Stats;
      try {
        stats = await benchFn(pass, opts);
        stats.vram = {
          resident,
          perPass: (meter.stop() - resident - harness) / Math.max(1, pass.encodes),
        };
      } finally {
        await pass.finish();
      }
      return await finish(stats);
    }

    if (work?.before) opts.before = work.before;
    if (work?.after) opts.after = work.after;
    const hook = work?.snapshot;
    if (hook !== undefined && 'function' !== typeof hook)
      throw new TypeError('expected snapshot to be a function');

    let first: unknown;
    let snapshot: Snapshot | undefined;
    opts.$first = async (value: unknown) => {
      first = value;
      if (!hook) return;
      const output = await hook();
      if (output === undefined) throw new TypeError('expected a value to snapshot, got undefined');
      snapshot = toSnapshot(output);
    };

    const fn = kind(work) === 'fn' ? work : work?.step;
    if (n.done || kind(fn, true) !== 'fn')
      throw new TypeError('expected benchmarkable yield from generator');
    if (work.input !== undefined) {
      if (typeof work.input !== 'function') throw new TypeError('Expected an input factory');
      opts.params = {
        0: () => {
          const input = work.input();
          return typeof input?.then === 'function'
            ? Promise.resolve(input).then((value) => ({ input: value }))
            : { input };
        },
      };
    } else if (fn.length) {
      throw new TypeError('Expected an input factory for the CPU step');
    }

    const stats = await benchFn(fn, opts);
    stats.kind = 'yield';
    return await finish(stats, first, snapshot);
  } finally {
    // A throw anywhere above must not leave the device patched for the next case
    meter?.stop();
    try {
      await g?.return(undefined);
    } finally {
      await gpu.finish();
    }
  }
}

/**
 * Core benchmark engine for zero-arg and parameterised functions.
 *
 * Warms the workload, then generates an {@link AsyncFunction} loop that handles
 * batching, parameter injection, and hardware counters. Sampling stops once
 * both `min_samples` and `min_cpu_time` are met. Memory diagnostics follow
 * in a separate pass. The generated source is attached as `debug` on the
 * returned stats.
 */
async function benchFn(
  work: ((...args: any[]) => any) | TimedPass,
  options: MeasureOptions
): Promise<Stats> {
  const opts = samplingOptions(options);
  const gpu = typeof work !== 'function';
  const fn = gpu ? work.sample : work;
  if (gpu) {
    opts.sample_gc = false;
    opts.concurrency = 1;
    // GPU clocks take tens of milliseconds of sustained load to settle.
    opts.warmup_settle = Math.max(options.warmup_settle ?? 0, 5e7);
    opts.warmup_time = Math.max(options.warmup_time ?? 0, 2e8);
  }
  if (opts.before && 'function' !== typeof opts.before)
    throw new TypeError('expected before to be a function');
  if (opts.after && 'function' !== typeof opts.after)
    throw new TypeError('expected after to be a function');
  const hasHooks = !!(opts.before || opts.after);
  if (hasHooks && opts.concurrency !== 1)
    throw new TypeError('expected concurrency: 1 with before or after hooks');

  if (opts.batch === true && (hasHooks || gpu))
    throw new TypeError('batching requires a CPU benchmark without per-call hooks');

  const now: () => number = opts.now;
  const consume = opts.$consume ?? do_not_optimize;
  // Chrome verifies trace coverage with the initial collection. Mark sampling only after warmup.
  const observer = opts.sample_gc && !hasHooks ? await GcObservation.create() : undefined;
  const started = now();
  const deadline = started + opts.warmup_time;
  // Reserve most of the budget for the loop that will actually record samples.
  let warmup = createWarmup(
    gpu ? deadline : started + opts.warmup_time / 5,
    opts.warmup_samples,
    started + opts.warmup_settle
  );
  let async = false;
  let single = 0;
  const params: string[] = Object.keys(opts.params);
  let workload: OptimizationSample | null = null;
  const compiler = optimization?.turboFan;
  let deferredCompiler: typeof compiler;
  let verifiedTurboFan = false;
  let requestedTurboFan = false;
  let observeWorkload: ReturnType<typeof optimizationClock>;

  {
    const $p = Array.from({ length: params.length }, () => 0);

    if (opts.before) {
      const result = opts.before();
      if (canBeThenable(result)) await result;
    }
    for (let o = 0; o < params.length; o++) {
      $p[o] = await opts.params[o]();
    }

    observeWorkload = optimizationClock(now());
    const t0 = now();
    const r = fn(...$p);
    let t1: number;
    let first: unknown;

    if ((async = r instanceof Promise)) {
      first = await r;
      if (!gpu && first !== void 0) consume(first);
      t1 = now();
    } else {
      first = r;
      if (!gpu && r !== void 0) consume(r);
      t1 = now();
    }

    if (!gpu && opts.$first) await opts.$first(first);

    if (opts.after) {
      const result = opts.after();
      if (canBeThenable(result)) await result;
    }

    // Collect once before warming the workload. A collection can invalidate optimized code.
    if (opts.gc) opts.gc();
    recordWarmup(warmup, gpu ? (first as number) : t1 - t0, 1, opts, now());
    workload = observeWorkload(optimization?.tier(fn), now());
    async function warmCalls(limit: number) {
      let duration = 0;
      let iterations = 0;
      while (iterations < limit && now() < warmup.deadline) {
        if (opts.before) {
          const result = opts.before();
          if (canBeThenable(result)) await result;
        }
        for (let oo = 0; oo < params.length; oo++) {
          $p[oo] = await opts.params[oo]();
        }

        const t0 = now();
        const value = async ? await fn(...$p) : fn(...$p);
        if (!gpu && value !== void 0) consume(value);
        duration += gpu ? value : now() - t0;
        if (opts.after) {
          const result = opts.after();
          if (canBeThenable(result)) await result;
        }
        iterations++;
      }
      if (iterations) recordWarmup(warmup, duration, iterations, opts, now());
      workload = observeWorkload(optimization?.tier(fn), now());
    }
    const prepared =
      opts.warmup_samples > 0 &&
      opts.warmup_time > 0 &&
      now() < warmup.deadline &&
      compiler?.prepare(fn);
    // Compile the submission loop before checking GPU timestamps for stability.
    if (gpu && prepared) {
      await warmCalls(15);
      if (now() < warmup.deadline && compiler?.compile(fn)) {
        requestedTurboFan = true;
        warmup = createWarmup(warmup.deadline, opts.warmup_samples, warmup.settled);
      }
    }
    while (
      !isWarmupDone(warmup, opts, now()) &&
      !(prepared && !gpu && (warmup.stable || workload?.tier === 'TurboFan'))
    )
      await warmCalls(warmup.iterations);
    single = warmup.single;
    if (!gpu && prepared && now() < deadline) {
      // A replayed block makes the calls the pilot made to estimate its batch
      if (!hasHooks && opts.batch_samples && now() < warmup.deadline)
        await warmCalls(batchSize(opts, single));
      // Give V8 feedback from the body and its hooks before it chooses what to inline.
      if (hasHooks) deferredCompiler = compiler;
      else if (compiler?.compile(fn)) {
        requestedTurboFan = true;
        await warmCalls(1);
        // Use the median of warmed windows for the pilot and the same preparation on replay.
        for (let i = 0; i < opts.warmup_samples && now() < warmup.deadline; i++)
          await warmCalls(warmup.iterations);
        single = warmup.single;
        verifiedTurboFan = optimization?.tier(fn) === 'TurboFan';
      }
      if (!verifiedTurboFan) {
        while (!isWarmupDone(warmup, opts, now())) await warmCalls(warmup.iterations);
        single = warmup.single;
      }
    }
  }

  const canBatch = !hasHooks && !gpu;
  let batch = canBatch && (opts.batch ?? single <= opts.batch_threshold);

  let batchSamples: number = batch ? (opts.batch_samples ?? batchSize(opts, single)) : 0;
  if (batch && batchSamples < 1)
    throw new TypeError('expected at least one iteration per batched sample');

  // Estimate the initial batch from a continuous loop without per-call clock reads.
  // Parameter generation requires separate timing.
  if (
    opts.batch_samples === undefined &&
    opts.warmup_samples > 0 &&
    batch &&
    !params.length &&
    now() < warmup.deadline
  ) {
    const t0 = now();
    for (let o = 0; o < batchSamples; o++) {
      const value = async ? await fn() : fn();
      if (value !== void 0) consume(value);
    }
    const end = now();
    const perCall = (end - t0) / batchSamples;
    if (end >= deadline && opts.batch === undefined) batch = perCall <= opts.batch_threshold;
    batchSamples = batch ? batchSize(opts, perCall) : 0;
  }

  const call = (concurrency: number, unroll?: number): string => {
    if (!params.length) return '$fn()';

    const args = params.map((_, parameter) => {
      if (unroll === void 0) return `param_${parameter}_${concurrency}`;
      return `param_${parameter}_${concurrency}[${unroll === 0 ? '' : `${unroll} + `}param_offset]`;
    });
    return `$fn(${args.join(', ')})`;
  };

  const calls = (unroll?: number): string => {
    if (gpu) return 'const gpuTime = await $fn();';

    if (async && opts.concurrency > 1) {
      return `
        {
          const _result = await Promise.all([
            ${Array.from({ length: opts.concurrency }, (_, concurrency) => `${call(concurrency, unroll)},`).join('\n')}
          ]);
          $consume(_result, ${unroll ?? 0});
        }
      `;
    }

    return Array.from(
      { length: opts.concurrency },
      (_, concurrency) => `
        {
          const _result = ${async ? 'await ' : ''}${call(concurrency, unroll)};
          if (void 0 !== _result) $consume(_result, ${(unroll ?? 0) * opts.concurrency + concurrency});
        }
      `
    ).join('\n');
  };

  // Bound plan changes within the shared deadline. Replayed plans stay fixed.
  let adjustments = canBatch && opts.batch_samples === undefined ? 2 : 0;
  let preparedCalls = 0;
  const prepareUntil = started + opts.warmup_time * 0.8;
  for (;;) {
    const prepareParams = !params.length
      ? ''
      : !batch
        ? Array.from({ length: params.length }, (_, p) =>
            Array.from(
              { length: opts.concurrency },
              (_, c) => `
            if ((param_${p}_${c} = $params[${p}]()) instanceof Promise) param_${p}_${c} = await param_${p}_${c};
          `
            ).join('\n')
          ).join('\n')
        : `
        for (let o = 0; o < ${batchSamples}; o++) {
          ${Array.from({ length: params.length }, (_, p) =>
            Array.from(
              { length: opts.concurrency },
              (_, c) => `
              if ((param_${p}_${c}[o] = $params[${p}]()) instanceof Promise) param_${p}_${c}[o] = await param_${p}_${c}[o];
            `
            ).join('\n')
          ).join('\n')}
        }
      `;
    const hook = (name: 'before' | 'after') =>
      opts[name] ? `{ const result = $${name}(); if ($canBeThenable(result)) await result; }` : '';
    const prepare = `${hook('before')}\n${prepareParams}`;
    const body = `
    ${
      !batch
        ? calls()
        : `
      for (let o = 0; o < ${(batchSamples / opts.batch_unroll) | 0}; o++) {
        ${!params.length ? '' : `const param_offset = o * ${opts.batch_unroll};`}
        ${Array.from({ length: opts.batch_unroll }, (_, unroll) => calls(unroll)).join('\n')}
      }
      for (let param_offset = ${Math.floor(batchSamples / opts.batch_unroll) * opts.batch_unroll}; param_offset < ${batchSamples}; param_offset++) {
        ${calls(0)}
      }
    `
    }
  `;
    const collect = !!(opts.gc && !opts.gc.fallback);
    const samples = createSamples(opts.max_samples);
    const observation = new GcScope(observer);
    const awaitGcOutsideLoop = !opts.heap;
    const after = hook('after');
    // Run each sample's hook before the next sample, or after the final tier check.
    const afterSample = after ? `if (_ > 0) ${after}` : '';
    const verify = !gpu && opts.warmup_samples > 0 && samples.length > 0 && now() < deadline;
    const warmed = batch && verify && !opts.$counters;
    let benchmarkEnd: OptimizationTier | null = null;
    let samplingWarmup = warmup;
    const entry = {
      get deadline() {
        return samplingWarmup.deadline;
      },
      // V8 can invalidate the compiled loop if GC clears its warmup call target.
      settle: undefined as ((count: number, elapsed: number) => boolean | null) | undefined,
      tier: undefined as OptimizationTier | undefined,
      at: 0,
      finish(harnessTier?: OptimizationTier) {
        deopts?.finish();
        benchmarkEnd = optimization?.samplingTier(optimization.tier(fn), harnessTier, batch) ?? null;
      },
    };

    const initCounters = opts.$counters ? 'try { $counters.init(); _hc = true; } catch {}' : '';
    const loop: (...args: any[]) => Promise<any> = new AsyncFunction(
      '$fn',
      '$gc',
      '$now',
      '$heap',
      '$params',
      '$counters',
      '$consume',
      '$before',
      '$after',
      '$canBeThenable',
      '$summary',
      '$observation',
      '$samples',
      '$summarize',
      '$minSamples',
      '$minTime',
      '$warm',
      '$entry',
      '$vm',
      '$settle',
      '$recordSamples',
      '$recordTime',
      `
    ${opts.warmup_samples > 0 && optimization?.frame ? `$entry.tier = ${optimization.frame}; $entry.at = $now();` : ''}
    ${!opts.$counters ? '' : 'let _hc = false;'}
    ${initCounters ? `if (!$settle) ${initCounters}` : ''}

    let _ = 0; let t = 0;

    ${Array.from({ length: params.length }, (_, p) =>
      Array.from(
        { length: opts.concurrency },
        (_, c) => `
        let param_${p}_${c} = ${!batch ? 'null' : `new Array(${batchSamples}).fill(undefined)`};
      `
      ).join('\n')
    ).join('\n')}

    for (;; _++) {
      const atLimit = _ >= ${samples.length} || (_ >= $minSamples && t >= $minTime);
      if (atLimit && !$settle) break;
      ${afterSample}
      if (atLimit || ($settle && $now() >= $entry.deadline)) {
        const settled = $entry.settle(_, t);
        if (settled === null) return;
        if (settled) {
          $minSamples = $recordSamples;
          $minTime = $recordTime;
          $settle = false;
          ${initCounters}
        }
        ${optimization?.frame ? `$entry.tier = ${optimization.frame}; $entry.at = $now();` : ''}
        _ = 0; t = 0;
        if ($minSamples <= 0 && $minTime <= 0) break;
      }
      ${prepare}
      ${!opts.$counters ? '' : 'if (_hc) try { $counters.before(); } catch {};'}
      const t0 = $now();
      ${body}
      const t1 = $now();
      ${!opts.$counters ? '' : 'if (_hc) try { $counters.after(); } catch {};'}

      const diff = ${gpu ? 'gpuTime' : 't1 - t0'};
      t += t1 - t0;
      $samples[_] = diff ${!batch ? '' : `/ ${batchSamples}`};
    }
    ${opts.warmup_samples > 0 && optimization ? `if (_ > 0) $entry.finish(${optimization.frame ?? ''});` : ''}
    ${afterSample}
    if ($warm) return t / _;

    const gc = ${awaitGcOutsideLoop ? '' : 'await '}$observation.finish(t, _ * ${batch ? batchSamples : 1}, ${now === runtimeNow && !gpu});
    ${
      !opts.$counters
        ? ''
        : `
      let counters;
      try {
        if (_hc) counters = $counters.translate(${!batch ? 1 : batchSamples}, _);
      } finally {
        if (_hc) try { $counters.deinit(); } catch {}
      }
    `
    }

    ${memoryPass({ heap: !!opts.heap, gc: collect, prepare, body, after, iterations: batch ? batchSamples : 1 })}

    return {
      ...$summarize($samples, _, ${opts.warmup_tolerance}),
      ticks: _ ${!batch ? '' : `* ${batchSamples}`},
      plan: { clock: '${gpu ? 'gpu' : 'cpu'}', batch: ${batch}, batch_samples: ${batchSamples}, batch_unroll: ${opts.batch_unroll}, samples: _ },
      ${!opts.heap ? '' : 'heap: $summary(heap),'}
      gc,
      ${!opts.$counters ? '' : '...(!_hc ? {} : { counters }),'}
    };
  `
    );

    // An unbatched sample calls the function once between clock reads. Once the
    // engine optimizes this loop it inlines the function and times code compiled
    // in the loop's context, which runs tight loops up to 2x slower than the
    // function on its own. Each sample is long enough that interpreting the loop
    // around it costs nothing measurable.
    if (!batch) never_optimize(loop);

    const watchDeopts: MeasureOptions['$deopts'] = opts.$deopts;
    // Natives cannot describe a bound, proxied or built-in function, and the
    // engine reports no tier for one.
    const deopts = optimization?.tier(fn) ? watchDeopts?.(batch ? [fn, loop] : [fn]) : undefined;
    // A slow call can fill a window on its own. Short calls share a window.
    const run = (
      warm: boolean,
      minSamples = warm ? opts.warmup_samples : opts.min_samples,
      settle = false
    ) =>
      loop(
        fn,
        opts.gc,
        opts.now,
        opts.heap,
        opts.params,
        opts.$counters,
        consume,
        opts.before,
        opts.after,
        canBeThenable,
        summarize,
        observation,
        samples,
        summarizeSamples,
        settle && !warm ? 1 : minSamples,
        warm ? 0 : settle ? opts.batch_duration : opts.min_cpu_time,
        warm,
        entry,
        dollar_vm,
        settle,
        warm ? minSamples : opts.min_samples,
        warm ? 0 : opts.min_cpu_time
      );

    try {
      const observeHarness = optimizationClock(now());
      let harness: OptimizationSample | null = readHarness();
      let benchmark: OptimizationSample | null = null;
      function readHarness(): OptimizationSample | null {
        return optimization?.frame
          ? observeHarness(entry.tier, entry.at)
          : observeHarness(optimization?.tier(loop), now());
      }
      function readBenchmark(at = now()): OptimizationSample | null {
        const tier = optimization?.samplingTier(workload?.tier, harness?.tier, batch);
        return tier ? { tier, time: at - started } : null;
      }
      let resized = batchSamples;
      if (verify) {
        samplingWarmup = createWarmup(deadline, opts.warmup_samples, now() + opts.warmup_settle);
        let priming = warmed;
        let mayRecompile = verifiedTurboFan;
        function resize(cost: number) {
          const perCall = cost / (batchSamples || 1);
          const useBatch = opts.batch ?? perCall <= opts.batch_threshold;
          const undersized = cost < Math.max(opts.batch_floor ?? 0, opts.batch_duration / 2);
          if (batch !== useBatch || (batch && (undersized || cost > 2 * opts.batch_duration))) {
            resized = useBatch ? batchSize(opts, perCall) : 0;
          }
          return resized !== batchSamples;
        }

        // Use a single slow batch only if another would exhaust warm-up.
        // Otherwise the recent median can filter out a compilation pause.
        function resizeBeforeDeadline(cost: number, at: number) {
          return (
            adjustments > 0 &&
            batch &&
            cost > 2 * opts.batch_duration &&
            cost >= deadline - at &&
            resize(cost)
          );
        }

        entry.settle = (count, elapsed) => {
          const at = now();
          if (count && resizeBeforeDeadline(elapsed / count, at)) return null;
          if (priming) {
            priming = false;
            return at < deadline ? true : null;
          }
          const previousTier = harness?.tier;
          const previousWorkload = workload?.tier;
          harness = readHarness();
          workload = observeWorkload(optimization?.tier(fn), at);
          const changed =
            workload?.tier !== previousWorkload || (batch && harness?.tier !== previousTier);
          if (changed) {
            samplingWarmup = createWarmup(deadline, opts.warmup_samples, samplingWarmup.settled);
          }
          if (count) {
            const calls = batchSamples || 1;
            preparedCalls += count * calls;
            const median = samples.subarray(0, count).sort()[count >> 1] * calls;
            // Individual readings can round to zero even when the window resolves.
            const duration = median <= (opts.batch_floor ?? 0) ? elapsed : median * count;
            recordWarmup(samplingWarmup, duration, count, opts, at);
          }

          // A compiled entry says nothing about hot callees. Give them repeated
          // calls while reserving the end of the budget for settling and sizing.
          const prepared = preparedCalls >= 10_000 || at >= prepareUntil;
          const cost = samplingWarmup.single;
          const oversized = batch && cost > 2 * opts.batch_duration;
          const ready = at >= samplingWarmup.settled && samplingWarmup.count >= opts.warmup_samples;
          if (
            adjustments &&
            ((ready && (prepared || oversized)) || (at >= deadline && samplingWarmup.count)) &&
            resize(cost)
          )
            return null;
          if (at < deadline) {
            if (mayRecompile && workload?.tier !== 'TurboFan') {
              mayRecompile = false;
              compiler?.compile(fn);
              samplingWarmup = createWarmup(deadline, opts.warmup_samples, samplingWarmup.settled);
              return false;
            }
            if (!prepared) {
              samplingWarmup.settledAt = 0;
              return false;
            }
            if (deferredCompiler) {
              requestedTurboFan = deferredCompiler.compile(fn);
              deferredCompiler = undefined;
              samplingWarmup = createWarmup(deadline, opts.warmup_samples, samplingWarmup.settled);
              return false;
            }
            const tier = readBenchmark(at)?.tier;
            if (batch && workload && optimization?.frame && !tier) return false;
            if (optimization?.shouldWaitForPromotion?.(tier, requestedTurboFan)) return false;
          }

          if (!isWarmupDone(samplingWarmup, opts, at)) return false;
          benchmark = readBenchmark(at);
          deopts?.start();
          observation.start();
          return true;
        };
        optimization?.keepOutOfLine?.(entry.settle);
        if (warmed) {
          const preparedLoop = compiler?.prepare(loop);
          // Prime the transition into recording before compiling the loop.
          for (let i = 0; i < 3 && now() < deadline; i++) await run(true, 0);
          const passes = preparedLoop ? opts.warmup_samples : 1;
          for (let i = 0; i <= passes && now() < deadline; i++) {
            const cost = await run(true, 1, i === passes);
            if (cost === undefined || resizeBeforeDeadline(cost, now())) break;
          }
          priming = false;
          if (preparedLoop && resized === batchSamples && now() < deadline) compiler?.compile(loop);
          harness = readHarness();
        }
      } else {
        workload = observeWorkload(optimization?.tier(fn), now());
        benchmark = readBenchmark();
        deopts?.start();
        observation.start();
      }

      const recorded =
        resized === batchSamples ? await run(false, opts.min_samples, verify) : undefined;
      if (resized !== batchSamples) {
        adjustments--;
        batch = resized > 0;
        batchSamples = resized;
        continue;
      }
      if (opts.warmup_samples > 0 && optimization?.frame) {
        harness = readHarness();
        benchmark = readBenchmark(entry.at);
      }
      const clockFloor = gpu
        ? undefined
        : (opts.batch_floor ?? (now === runtimeNow ? calibrateClock().batch_floor : undefined));
      const settled = gpu ? warmup.settledAt : verify && samplingWarmup.settledAt;
      const measured = {
        kind: gpu ? ('gpu' as const) : ('fn' as const),
        debug: loop.toString(),
        ...clockWarning(recorded.p50 * (batchSamples || 1), clockFloor),
        ...(settled
          ? {
              warmup: {
                time: settled - started,
                phase: gpu ? ('workload' as const) : ('sampling' as const),
              },
            }
          : opts.warmup_samples > 0 && opts.warmup_time > 0
            ? { unsettled: true }
            : {}),
        ...(!gpu && opts.warmup_samples > 0
          ? {
              optimization: {
                mode: 'prepared' as const,
                ...(requestedTurboFan ? { target: 'TurboFan' as const } : {}),
                ...(deopts ? { window: deopts.observed() } : {}),
                benchmark: [benchmark],
                benchmarkEnd: [benchmarkEnd],
                workload: [workload],
                ...(warmed ? { harness: [harness] } : {}),
              },
            }
          : {}),
        ...recorded,
      };
      if (observer && awaitGcOutsideLoop) measured.gc = await measured.gc;
      if (!observer) delete measured.gc;
      return measured;
    } finally {
      observation.cancel();
    }
  }
}
