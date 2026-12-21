export { measure } from './lib/measure.ts';
export { do_not_optimize } from './lib/runtime.ts';
import { COLOR_NAMES } from '../utils/ansi.ts';
import { formatNs } from '../utils/units.ts';
import { arch, colors, cpu, runtime, version } from './env.ts';
import type { FrameOptions } from './frames.ts';
import { measure } from './lib/measure.ts';
import { checkRequirements, type Requirement, Unavailable } from './requirements.ts';
import { _print, kind } from './lib/runtime.ts';
import { renderReport, type RenderedCollection } from './render.ts';
import {
  type BlockJob,
  type BlockPlan,
  type Collection,
  type Context,
  type GeneratorBench,
  type Trial,
  isAssertionError,
} from './types.ts';

let compactByDefault = false;
let $counters: any = null;
let COLLECTIONS: Collection[] = [{ id: 0, name: null, types: [], trials: [] }];

export interface CommonBenchOptions {
  args?: Record<string, readonly unknown[]>;
  requires?: readonly Requirement[];
  gc?: boolean;
  baseline?: boolean;
  compact?: boolean;
  highlight?: string | false;
}

export interface BenchOptions extends CommonBenchOptions {
  batch?: boolean;
  heap?: boolean;
  counters?: boolean;
  concurrency?: number;
}

/**
 * Tune overrides that replay a pilot block's plan exactly: the batching
 * decision is forced and the sample count is fixed with no time floor, so
 * every block does identical work regardless of environment speed.
 */
function planOverrides(plan?: BlockPlan): Record<string, unknown> {
  if (!plan) return {};
  return {
    frameHz: plan.frameHz,
    batch: plan.batch,
    batch_samples: plan.batch_samples,
    batch_unroll: plan.batch_unroll,
    min_samples: plan.samples,
    max_samples: plan.samples,
    min_cpu_time: 0,
  };
}

export class B {
  readonly f: (...args: any[]) => any;
  readonly _name: string;
  readonly mode: 'cpu' | 'gpu' | 'frames';
  readonly options: BenchOptions & FrameOptions;
  readonly _args: Trial['args'] = {};
  _group = 0;

  constructor(name: string, gen: GeneratorBench);
  constructor(
    name: string,
    fn: (...args: any[]) => any,
    options?: BenchOptions & FrameOptions,
    mode?: B['mode']
  );
  constructor(
    name: string,
    fn: (...args: any[]) => any,
    options: BenchOptions & FrameOptions = {},
    mode: B['mode'] = 'cpu'
  ) {
    if (!kind(fn)) throw new TypeError('expected generator or one-shot function');
    if ('input' in options) throw new TypeError('Yield { input, step } to define benchmark inputs');
    const { highlight, args, concurrency } = options;
    if (concurrency !== undefined && (!Number.isSafeInteger(concurrency) || concurrency < 1))
      throw new RangeError('Expected a positive concurrency');
    for (const key of ['batch', 'gc', 'heap', 'counters'] as const) {
      if (options[key] !== undefined && typeof options[key] !== 'boolean')
        throw new TypeError('expected ' + key + ' to be a boolean');
    }
    if (highlight && !COLOR_NAMES.includes(highlight)) throw new TypeError('invalid highlight color');
    for (const [key, values] of Object.entries(args ?? {})) {
      if (!Array.isArray(values)) throw new TypeError('invalid arguments map value');
      this._args[key] = [...values];
    }
    this.f = fn;
    this._name = name;
    this.options = { compact: compactByDefault, ...options };
    this.mode = mode;
  }

  *_names(): Generator<string> {
    for (const entry of this._cases()) yield entry.name;
  }

  private *_cases(): Generator<Trial['runs'][number]> {
    const args = Object.keys(this._args);
    if (!args.length) {
      yield { name: this._name, args: {} };
    } else {
      const offsets = Array.from<number>({ length: args.length }).fill(0);
      const runs = args.reduce((len: number, name: string) => len * this._args[name].length, 1);

      for (let o = 0; o < runs; o++) {
        {
          const _args: Record<string, any> = {};
          let _name = this._name;
          for (let oo = 0; oo < args.length; oo++)
            _args[args[oo]] = this._args[args[oo]][offsets[oo]];
          for (let oo = 0; oo < args.length; oo++)
            _name = _name.replaceAll(`\$${args[oo]}`, _args[args[oo]]);

          yield { name: _name, args: _args };
        }

        let offset = 0;
        do {
          offsets[offset] = (1 + offsets[offset]) % this._args[args[offset]].length;
        } while (0 === offsets[offset++] && offset < args.length);
      }
    }
  }

  /** Measures every case, or only the case at index `only`, leaving the others without stats. */
  async run(
    thrw = false,
    _tune: any = {},
    plans?: Array<BlockPlan | undefined>,
    only?: number
  ): Promise<Trial> {
    const { gc, batch, requires, baseline, highlight, compact, heap, counters, concurrency } =
      this.options;
    const gcMode = _tune.sample_gc !== false && gc !== false;
    const gpu = this.mode === 'gpu';
    const frames = this.mode === 'frames' ? this.options : undefined;
    const args = Object.keys(this._args);
    const kind = 0 === args.length ? 'static' : 1 === args.length ? 'args' : 'multi-args';

    const tune = {
      ..._tune,
      $counters: counters === false ? false : (_tune.$counters ?? $counters),
      concurrency: concurrency ?? _tune.concurrency,
      batch: batch ?? _tune.batch,
      $gpu: gpu,
      $gpuOptions: gpu ? this.options : undefined,
      $frames: frames,
      sample_gc: gcMode,
      // Allow browser adapters to skip collection when no native hook exists.
      gc: _tune.gc === false || 'function' === typeof _tune.gc ? _tune.gc : undefined,

      heap:
        frames || heap === false
          ? false
          : (_tune.heap ??
            (await (async () => {
              if ((globalThis.performance as any)?.memory) {
                return () => (performance as any).memory.usedJSHeapSize;
              }
              // Bun exposes process memory and the last collection's heap, not live allocations.
              if ((globalThis as any).Bun) return;

              try {
                const _v8 = 'node:v8';
                const { getHeapStatistics } = await import(_v8);
                getHeapStatistics();
                return () => {
                  const m = getHeapStatistics();
                  return m.used_heap_size + m.malloced_memory + m.external_memory;
                };
              } catch {}
            })())),
    };

    const runs: Trial['runs'] = [];
    for (const run of this._cases()) {
      const index = runs.length;
      runs.push(run);
      if (only !== undefined && only !== index) continue;
      try {
        if (requires?.length) await checkRequirements(requires, gpu || frames?.metric === 'gpu');
        run.stats = await measure(this.f, {
          ...tune,
          ...(kind === 'static' ? {} : { args: run.args }),
          ...planOverrides(plans?.[index]),
        });
      } catch (err) {
        if (err instanceof Unavailable) run.skipped = err.message;
        else if (thrw) throw err;
        else run.error = err;
      }
    }
    return {
      runs,
      kind,
      args: this._args,
      alias: this._name,
      group: this._group,
      gcMode,
      baseline: baseline ?? false,
      style: { highlight: highlight ?? false, compact: compact ?? false },
    };
  }
}

// ------ collections ------

export function boxplot(f: () => any): void | Promise<void> {
  return _c(f, 'x');
}
export function barplot(f: () => any): void | Promise<void> {
  return _c(f, 'b');
}
export function summary(f: () => any): void | Promise<void> {
  return _c(f, 's');
}
export function lineplot(f: () => any): void | Promise<void> {
  return _c(f, 'l');
}
export function group(name: any, f?: () => any): void | Promise<void> {
  if (typeof name === 'function') {
    f = name;
    name = null;
  }
  return _c(f!, 'g', name);
}

export function registerTrial(trial: B): B {
  const collection = COLLECTIONS[COLLECTIONS.length - 1];
  trial._group = collection.id;
  collection.trials.push(trial);
  return trial;
}

export function compact(f: () => any): void | Promise<void> {
  const old = compactByDefault;
  compactByDefault = true;

  const r = f();
  if (!(r instanceof Promise)) compactByDefault = old;
  else return r.then(() => ((compactByDefault = old), void 0));
}

const _c = (f: () => any, t: string, name: string | null = null): void | Promise<void> => {
  const last = COLLECTIONS[COLLECTIONS.length - 1];
  COLLECTIONS.push({
    trials: [],
    name: name ?? last.name,
    id: COLLECTIONS.length,
    types: [t, ...last.types],
  });

  const r = f();
  const n: Collection = { trials: [], name: last.name, types: last.types, id: COLLECTIONS.length };
  if (!(r instanceof Promise)) COLLECTIONS.push(n);
  else return r.then(() => (COLLECTIONS.push(n), void 0));
};

// ------ run ------

function defaults(opts: any): void {
  opts.print ??= _print;
  opts.throw ??= false;
  opts.filter ??= /.*/;
  opts.format ??= 'pretty';
  opts.colors ??= colors();
  opts.tune ??= {};
  opts.observe ??= (trial: any) => trial;
  opts.run_trial ??= (trial: B, _index: number) => trial.run(opts.throw, opts.tune);
}

/**
 * Initialize process-local hardware counters from the module named by
 * `LABS_COUNTERS` when one is configured and the platform supports it.
 */
async function initCounters(arch: string | null, runtime: string | null): Promise<void> {
  const module = (globalThis as any).process?.env?.LABS_COUNTERS;
  if (!module || $counters || !['bun', 'node', 'deno'].includes(runtime as string)) return;

  if (arch?.includes?.('darwin')) {
    try {
      $counters = await import(module);
      if (0 !== (globalThis as any).process.getuid()) throw (($counters = false), 1);
    } catch {}
  }

  if (!$counters && arch?.includes?.('linux')) {
    try {
      $counters = await import(module);
    } catch (err: any) {
      if (err?.message?.includes?.('PermissionDenied')) $counters = false;
    }
  }
}

export function blockJobs(
  jobs: Array<{ trial: B; index: number }>,
  registry: Array<{ groupName: string }>
): BlockJob[] {
  return jobs.map(({ trial, index }) => ({
    index,
    name: trial._name || 'anonymous',
    group: registry[index]?.groupName ?? '',
    names: [...trial._names()],
    gc: trial.options.gc !== false,
    gpu: trial.mode === 'gpu',
    frames: trial.mode === 'frames',
  }));
}

/** Run one registered trial by its global registration index. */
export function trialAt(index: number): B {
  const trials = COLLECTIONS.flatMap((c) => c.trials) as B[];
  const trial = trials[index];
  if (!trial) {
    throw new RangeError(`no bench registered at index ${index} (${trials.length} registered)`);
  }
  return trial;
}

export async function runTrialAt(
  index: number,
  tune: any = {},
  plans?: Array<BlockPlan | undefined>,
  only?: number
): Promise<Trial> {
  const trial = trialAt(index);
  await initCounters(await arch(), runtime());
  const result = await trial.run(false, tune, plans, only);
  // Workers only need display metadata. The digest identifies the measured values.
  if (result.kind !== 'static') {
    result.args = {};
    for (const run of result.runs) {
      try {
        run.args = JSON.parse(JSON.stringify(run.args));
      } catch {
        run.args = {};
      }
    }
  }
  return result;
}

export async function run(
  opts: any = {}
): Promise<{ layout: any[]; context: Context; benchmarks: Trial[] }> {
  defaults(opts);
  const t = Date.now();
  const benchmarks: Trial[] = [];
  // Empty-call probes only need a stable average.
  const cal = { min_cpu_time: 1e8, ...opts.calibrate };
  const filter = new RegExp(opts.filter);
  filter.lastIndex = opts.filter.lastIndex;
  // Every bench times a function, so one empty call calibrates them all.
  const selected = COLLECTIONS.some((collection) =>
    collection.trials.some((trial) => filter.test(trial._name))
  );
  const noop = selected ? await measure(() => {}, cal) : undefined;
  const _cpu = await measure(() => {}, { ...cal, batch_unroll: 1 });

  const context: Context = {
    now: t,
    arch: await arch(),
    version: version(),
    runtime: runtime(),

    cpu: {
      name: await cpu(),
      freq: 1 / _cpu.avg,
    },

    noop: {
      // Retain the field used by saved results with separate GC calibration.
      fn: noop,
      fn_gc: noop,
    },
  };

  await initCounters(context.arch, context.runtime);

  if (opts.execute) {
    const jobs: Array<{ trial: B; index: number }> = [];
    let index = 0;
    for (const collection of COLLECTIONS) {
      for (const trial of collection.trials) {
        const i = index++;
        if (opts.filter.test(trial._name)) jobs.push({ trial, index: i });
      }
    }
    const executed: Map<number, Trial> = await opts.execute(jobs);
    opts.run_trial = (_trial: B, i: number) => executed.get(i)!;
  }

  const layout = COLLECTIONS.map((c) => ({ name: c.name, types: c.types }));
  const format = 'string' === typeof opts.format ? opts.format : Object.keys(opts.format)[0];
  await (formats as any)[format](
    context,
    { ...opts, format: opts.format[format] },
    benchmarks,
    layout
  );
  return (
    (COLLECTIONS = [{ name: 0, types: [], trials: [] }] as any),
    { layout, context, benchmarks }
  );
}

const formats = {
  async quiet(_: any, opts: any, benchmarks: Trial[]) {
    let index = 0;
    for (const collection of COLLECTIONS) {
      for (const trial of collection.trials) {
        const i = index++;
        if (opts.filter.test(trial._name))
          benchmarks.push(opts.observe(await opts.run_trial(trial, i)));
      }
    }
  },

  async json(ctx: any, opts: any, benchmarks: Trial[], layout: any[]) {
    const print = opts.print;
    const debug = opts.format?.debug ?? true;
    const samples = opts.format?.samples ?? true;

    let index = 0;
    for (const collection of COLLECTIONS) {
      for (const trial of collection.trials) {
        const i = index++;
        if (opts.filter.test(trial._name))
          benchmarks.push(opts.observe(await opts.run_trial(trial, i)));
      }
    }

    print(
      JSON.stringify(
        {
          layout,
          benchmarks,
          context: ctx,
        },
        (k: string, v: any) => {
          if (!debug && k === 'debug') return '';
          if (!samples && k === 'samples') return null;

          if (!(v instanceof Error)) return v;
          return { name: v.name, message: String(v.message), stack: v.stack };
        },
        0
      )
    );
  },

  async markdown(ctx: any, opts: any, benchmarks: Trial[]) {
    let first = true;
    const print = opts.print;

    print(`clk: ~${ctx.cpu.freq.toFixed(2)} GHz`);
    print(`cpu: ${ctx.cpu.name}`);
    print(`runtime: ${ctx.runtime}${!ctx.version ? '' : ` ${ctx.version}`} (${ctx.arch})`);

    print('');

    let index = 0;
    for (const collection of COLLECTIONS) {
      const trials: Trial[] = [];
      if (!collection.trials.length) continue;

      for (const trial of collection.trials) {
        const i = index++;
        if (opts.filter.test(trial._name)) {
          let bench = await opts.run_trial(trial, i);

          bench = opts.observe(bench);
          trials.push(bench);
          benchmarks.push(bench);
        }
      }

      if (!trials.length) continue;
      if (!first) print('');
      const name_len = trials.reduce(
        (a: number, b: Trial) =>
          Math.max(
            a,
            b.runs.reduce((a: number, b: any) => Math.max(a, b.name.length), 0)
          ),
        0
      );
      print(
        `| ${(collection.name ? `✦ ${collection.name}` : !first ? '' : 'benchmark').padEnd(name_len)} | ${'avg'.padStart(2 + 14)} | ${'min'.padStart(2 + 9)} | ${'p75'.padStart(2 + 9)} | ${'p99'.padStart(2 + 9)} | ${'max'.padStart(2 + 9)} |`
      );
      print(
        `| ${'-'.repeat(name_len)} | ${'-'.repeat(2 + 14)} | ${'-'.repeat(2 + 9)} | ${'-'.repeat(2 + 9)} | ${'-'.repeat(2 + 9)} | ${'-'.repeat(2 + 9)} |`
      );

      first = false;

      for (const trial of trials) {
        for (const run of trial.runs) {
          if (run.skipped) print(`| ${run.name.padEnd(name_len)} | skipped: ${run.skipped} |`);
          else if (run.error)
            print(
              `| ${run.name.padEnd(name_len)} | ${isAssertionError(run.error) ? 'failed' : 'error'}: ${(run.error as any).message ?? run.error} |`
            );
          else
            print(
              `| ${run.name.padEnd(name_len)} | \`${`${formatNs(run.stats!.avg)}${run.stats!.frames ? '/frame' : run.stats!.measurements ? '/sample' : run.stats!.kind === 'gpu' ? '/pass' : '/iter'}`.padStart(14)}\` | \`${formatNs(run.stats!.min).padStart(9)}\` | \`${formatNs(run.stats!.p75).padStart(9)}\` | \`${formatNs(run.stats!.p99).padStart(9)}\` | \`${formatNs(run.stats!.max).padStart(9)}\` |`
            );
        }
      }
    }
  },

  async pretty(ctx: any, opts: any, benchmarks: Trial[]) {
    const renderedCollections: RenderedCollection[] = [];

    let index = 0;
    for (const collection of COLLECTIONS) {
      const renderedTrials: RenderedCollection['trials'] = [];
      for (const trial of collection.trials) {
        const i = index++;
        if (!opts.filter.test(trial._name)) continue;
        let bench = await opts.run_trial(trial, i);
        bench = opts.observe(bench);
        benchmarks.push(bench);
        renderedTrials.push({
          highlight: bench.style.highlight || null,
          compact: bench.style.compact,
          gcMode: bench.gcMode,
          bench,
        });
      }
      if (renderedTrials.length > 0) {
        renderedCollections.push({
          name: collection.name,
          types: collection.types,
          trials: renderedTrials,
        });
      }
    }

    renderReport(
      ctx,
      {
        print: opts.print,
        colors: opts.colors,
        format: opts.format,
        countersAvailable: $counters,
      },
      renderedCollections
    );
  },
};
