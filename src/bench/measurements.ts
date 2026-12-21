import { summarizeSorted } from '../stats.ts';
import type { BlockPlan } from './types.ts';

export interface Sample {
  readonly index: number;
  record: (name: string, unit: string, value: number) => void;
}

export interface Replay<T extends Sample = Sample> {
  record: (name: string, unit: string, read: (sample: T) => number) => void;
}

export type Measurements = Record<string, { unit: string; values: number[] }>;

export const nativeFrameMetrics = ['stutter', 'interval', 'work', 'gpu'];

/** Compare the meaning of the columns independently of their recording order. */
export function measurementSchema(data?: Measurements, plan?: BlockPlan) {
  if (!data) return;
  const units = Object.keys(data)
    .sort()
    .map((name) => [name, data[name].unit]);
  return JSON.stringify([plan?.reported?.metric, plan?.reported?.warmup, plan?.samples, units]);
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

/** The step and deferred readback share the original index, including warmup. */
export function recording<T extends Sample>(
  count: number,
  warmup: number,
  make: (sample: Sample) => T
) {
  if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(warmup) || warmup < 0)
    throw new RangeError('Expected a positive sample count and non-negative warmup count');
  const columns = new Map<string, { unit: string; values: Float64Array; next: number }>();
  function record(index: number, name: string, unit: string, value: number) {
    if (index < warmup) return;
    let column = columns.get(name);
    if (!column) {
      const reserved = ['intervalMs', 'workMs', 'gpuMs', 'drawCalls', 'memoryBytes'];
      if (
        typeof name !== 'string' ||
        !/^[a-zA-Z][\w.-]*$/.test(name) ||
        name in Object.prototype ||
        nativeFrameMetrics.includes(name) ||
        reserved.includes(name)
      )
        throw new TypeError('Invalid or reserved measurement name: ' + name);
      if (typeof unit !== 'string' || !/^[^\s\p{Cc}]+$/u.test(unit))
        throw new TypeError('Invalid unit for ' + name);
      column = { unit, values: new Float64Array(count), next: warmup };
      columns.set(name, column);
    }
    if (unit !== column.unit) throw new TypeError('Measurement unit changed for ' + name);
    if (!Number.isFinite(value) || value < 0) throw new RangeError('Invalid measurement for ' + name);
    if (column.next !== index) throw new Error('Record ' + name + ' once per measured sample');
    column.values[index - warmup] = value;
    column.next++;
  }
  const steps = Array.from({ length: count + warmup }, (_, index) =>
    make({ index, record: (name, unit, value) => record(index, name, unit, value) })
  );
  const replay: Replay<T> = {
    record(name, unit, read) {
      for (let i = warmup; i < steps.length; i++) {
        const step = steps[i];
        step.record(name, unit, read(step));
      }
    },
  };
  return {
    steps,
    replay,
    finish(this: void, metric?: string) {
      for (const [name, column] of columns) {
        if (column.next !== count + warmup)
          throw new Error('Record ' + name + ' once per measured sample');
      }
      if (metric !== undefined) {
        const column = columns.get(metric);
        if (!column) throw new TypeError('Missing measurement for ' + metric);
        if (!milliseconds(column.unit)) throw new TypeError('Expected ms, us or ns for ' + metric);
      }
      if (!columns.size) return;
      return Object.fromEntries(
        Array.from(columns, ([name, { unit, values }]) => [
          name,
          { unit, values: Array.from(values) },
        ])
      );
    },
  };
}
