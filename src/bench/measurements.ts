import { summarizeSorted } from '../stats.ts';
import { inputDigest } from './lib/snapshot.ts';
import type { BenchState, BlockPlan, Snapshot } from './types.ts';

export interface StepOptions {
  samples?: number;
  warmup?: number;
  seed?: number;
  metric?: 'interval' | 'work' | 'gpu' | 'stutter' | (string & {});
}

export interface InputContext {
  readonly index: number;
  readonly progress: number;
  readonly random: () => number;
}

export interface Sample<Input = unknown> {
  readonly input: Input;
  readonly index: number;
  readonly progress: number;
}

type Reading<T> = T | { unit: string; value: T };
type Columns = Record<string, Reading<ArrayLike<number>>>;
export type Row = Record<string, Reading<number>>;
export interface StepResult {
  snapshot?: unknown;
  measurements?: Columns;
}

export type Step<Input> = (sample: Sample<Input>) => Row | void;
type InputFactory<Input> = (context: InputContext) => Input;
export type StepDefinition<Input, Work, Bare = Work> =
  | Bare
  | ({ step: Work } & (undefined extends Input
      ? { input?: InputFactory<Input> }
      : { input: InputFactory<Input> }));
export type StepYield<Input> = StepDefinition<Input, Step<Input>, Step<undefined>>;
export interface StepState extends BenchState {
  seed: number;
  random: () => number;
}
export type StepGenerator<Yield, State = StepState> = (
  state: State
) => Generator<Yield, StepResult | void, void> | AsyncGenerator<Yield, StepResult | void, void>;
export type StepBench<Input = unknown> = StepGenerator<StepYield<Input>>;

export type Resume = () => Promise<{ snapshot?: Snapshot; measurements?: Columns }>;

/** Mark a single duration or a series of durations in milliseconds. */
export function ms<T extends number | ArrayLike<number>>(value: T) {
  return { unit: 'ms', value };
}

export type Measurements = Record<string, { unit: string; values: number[] }>;

export const nativeFrameMetrics = ['stutter', 'interval', 'work', 'gpu'];

/** Compare the meaning of the columns independently of their recording order. */
export function measurementSchema(data?: Measurements, plan?: BlockPlan) {
  if (!data) return;
  const units = Object.keys(data)
    .sort()
    .map((name) => [name, data[name].unit]);
  const reported = plan?.reported;
  return JSON.stringify([
    reported?.metric,
    reported?.warmup,
    reported?.seed,
    reported?.inputs,
    plan?.samples,
    units,
  ]);
}

export function mergeMeasurements(blocks: Measurements[]) {
  return Object.fromEntries(
    Object.entries(blocks[0]).map(([name, { unit }]) => [
      name,
      { unit, values: blocks.flatMap((block) => block[name].values) },
    ])
  );
}

export function summarizeMeasurements(data: Measurements) {
  return Object.fromEntries(
    Object.entries(data).map(([name, { unit, values }]) => {
      const { avg, p50, p95, p99, max } = summarizeSorted(
        Float64Array.from(values).sort(),
        'nearest'
      );
      return [name, { unit, avg, p50, p95, p99, max }];
    })
  );
}

export function milliseconds(unit: string) {
  switch (unit) {
    case 'ms':
      return 1;
    case 'us':
      return 1e-3;
    case 'ns':
      return 1e-6;
  }
}

function randomSource(seed: number) {
  return () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
}

/** Setup and input generation use independent random streams with the same seed. */
export function planSteps({ samples = 180, warmup = 60, seed = 1, metric }: StepOptions = {}) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
    throw new RangeError('Expected a 32-bit unsigned seed');
  if (!Number.isSafeInteger(samples) || samples < 1 || !Number.isSafeInteger(warmup) || warmup < 0)
    throw new RangeError('Expected a positive sample count and non-negative warmup count');

  function prepare<Input>(input?: (context: InputContext) => Input) {
    if (input !== undefined && typeof input !== 'function')
      throw new TypeError('Expected an input factory');
    const random = randomSource(seed);
    const steps = Array.from({ length: warmup + samples }, (_, index) => {
      const offset = index < warmup ? index : index - warmup;
      const count = index < warmup ? warmup : samples;
      const progress = count > 1 ? offset / (count - 1) : 0;
      const value = input && structuredClone(input({ index, progress, random }));
      return { index, progress, input: value };
    });
    const inputs = input && inputDigest(steps.map((step) => step.input));
    return { steps, inputs };
  }
  return { state: { seed, random: randomSource(seed) }, samples, warmup, metric, prepare };
}

export function assertSynchronous(value: unknown) {
  if (typeof (value as PromiseLike<unknown>)?.then === 'function') {
    void Promise.resolve(value).catch(() => {});
    throw new TypeError('Frame and GPU steps must be synchronous');
  }
}

/** Rows and columns share the original step index. Only measured values enter the trace. */
export function collectMeasurements(samples: number, warmup: number) {
  const data: Measurements = Object.create(null);
  function append(name: string, unit: string, index: number, value: number) {
    let column = data[name];
    if (!column) {
      if (
        !/^[a-zA-Z][\w.-]*$/.test(name) ||
        name in Object.prototype ||
        nativeFrameMetrics.includes(name) ||
        ['intervalMs', 'workMs', 'gpuMs'].includes(name)
      )
        throw new TypeError('Invalid or reserved measurement name: ' + name);
      if (typeof unit !== 'string' || !/^[^\s\p{Cc}]+$/u.test(unit))
        throw new TypeError('Invalid unit for ' + name);
      if ((name === 'drawCalls' && unit !== 'count') || (name === 'memoryBytes' && unit !== 'bytes'))
        throw new TypeError('Invalid unit for ' + name);
      column = data[name] = { unit, values: [] };
    }
    if (unit !== column.unit) throw new TypeError('Measurement unit changed for ' + name);
    if (!Number.isFinite(value) || value < 0) throw new RangeError('Invalid measurement for ' + name);
    if (column.values.length !== index - warmup)
      throw new Error('Return ' + name + ' once per measured sample');
    column.values.push(value);
  }
  function add(index: number, row: Row | void) {
    if (row === undefined) return;
    assertSynchronous(row);
    if (!row || typeof row !== 'object' || Array.isArray(row))
      throw new TypeError('Expected a measurement row or no return value');
    if (index < warmup) return;
    for (const name in row) {
      if (!Object.hasOwn(row, name)) continue;
      const item = row[name];
      if (typeof item === 'number')
        append(name, name === 'memoryBytes' ? 'bytes' : 'count', index, item);
      else if (item && typeof item === 'object') append(name, item.unit, index, item.value);
      else throw new TypeError('Invalid measurement for ' + name);
    }
  }
  function finish(columns?: Columns, metric?: string): Measurements | undefined {
    if (columns !== undefined && (!columns || typeof columns !== 'object' || Array.isArray(columns)))
      throw new TypeError('Expected named measurement columns');
    for (const [name, item] of Object.entries(columns ?? {})) {
      if (!item || typeof item !== 'object') throw new TypeError('Expected a column for ' + name);
      const values = 'value' in item ? item.value : item;
      const unit = 'unit' in item ? item.unit : name === 'memoryBytes' ? 'bytes' : 'count';
      if (values.length !== samples + warmup)
        throw new Error('Expected ' + (samples + warmup) + ' values including warmup for ' + name);
      for (let i = warmup; i < values.length; i++) append(name, unit, i, values[i]);
    }
    for (const [name, column] of Object.entries(data)) {
      if (column.values.length !== samples)
        throw new Error('Return ' + name + ' once per measured sample');
    }
    if (metric !== undefined) {
      if (!data[metric]) throw new TypeError('Missing measurement for ' + metric);
      if (!milliseconds(data[metric].unit))
        throw new TypeError('Expected ms, us or ns for ' + metric);
    }
    return Object.keys(data).length ? data : undefined;
  }
  return { add, finish };
}
