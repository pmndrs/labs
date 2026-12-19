import type { MeasureOptions } from '../types.ts';

type Options = Required<
  Pick<MeasureOptions, 'warmup_samples' | 'warmup_window' | 'warmup_tolerance' | 'batch_max'>
>;

/** A material change in the median must also separate the central ranges. */
function shifted(a: Float64Array, b: Float64Array, tolerance: number, trim: number) {
  const left = a[a.length >> 1];
  const right = b[b.length >> 1];
  if (Math.abs(left - right) <= tolerance * Math.min(left, right)) return false;
  return a[a.length - 1 - trim] < b[trim] || b[b.length - 1 - trim] < a[trim];
}

/** Count faster timings minus slower ones, treating differences within tolerance as ties. */
function rank(sorted: Float64Array, value: number, tolerance: number) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] * (1 + tolerance) < value) lo = mid + 1;
    else hi = mid;
  }
  const smaller = lo;
  hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] <= value * (1 + tolerance)) lo = mid + 1;
    else hi = mid;
  }
  return smaller - (sorted.length - lo);
}

/** Find the stretch whose timings differ most from the rest of the block. */
export function samplingShift(samples: Float64Array, tolerance: number): boolean | undefined {
  if (samples.length < 12) return undefined;
  const sorted = samples.slice().sort();
  // A sustained change moves the cumulative rank in one direction. Its two
  // extremes bound the stretch even when the original speed returns.
  let sum = 0;
  let low = 0;
  let high = 0;
  let lowIndex = 0;
  let highIndex = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += rank(sorted, samples[i], tolerance);
    if (sum < low) {
      low = sum;
      lowIndex = i + 1;
    }
    if (sum > high) {
      high = sum;
      highIndex = i + 1;
    }
  }

  const start = Math.min(lowIndex, highIndex);
  const end = Math.max(lowIndex, highIndex);
  const inside = samples.subarray(start, end);
  const outside = sorted.subarray(0, samples.length - inside.length);
  const shorter = Math.min(inside.length, outside.length);
  if (shorter < 5) return false;
  outside.set(samples.subarray(0, start));
  outside.set(samples.subarray(end), start);
  // Require full separation for small groups where chance runs are common.
  return shifted(inside.sort(), outside.sort(), tolerance, (shorter - 5) >> 3);
}

/** Keep two recent windows so a workload with a broad but repeatable distribution can settle. */
export function createWarmup(deadline: number, capacity: number, settled = 0) {
  const size = Math.max(1, capacity);
  return {
    iterations: 1,
    single: 0,
    deadline,
    settled,
    samples: new Float64Array(size * 2),
    previous: new Float64Array(size),
    recent: new Float64Array(size),
    count: 0,
    head: 0,
    resolvedWindows: 0,
    stable: false,
    settledAt: 0,
  };
}

export type WarmupState = ReturnType<typeof createWarmup>;

export function isWarmupDone(
  state: WarmupState,
  opts: Pick<Options, 'warmup_samples'>,
  now: number
): boolean {
  return opts.warmup_samples <= 0 || (state.stable && now >= state.settled) || now >= state.deadline;
}

/** Grow timing windows until recent per-call costs agree or the budget expires. */
export function recordWarmup(
  state: WarmupState,
  duration: number,
  iterations: number,
  opts: Options,
  now = 0
): WarmupState {
  const single = duration / iterations;
  if (opts.warmup_samples <= 0) {
    state.single = single;
    return state;
  }

  const { samples, previous, recent } = state;
  samples[state.head] = single;
  state.head = (state.head + 1) % samples.length;
  state.count = Math.min(state.count + 1, recent.length);
  const count = state.count;
  for (let i = 0; i < count; i++) {
    recent[i] = samples[(state.head + samples.length - 1 - i) % samples.length];
  }
  if (count === recent.length) recent.sort();
  else recent.subarray(0, count).sort();
  const median = recent[count >> 1];

  // Short windows can appear stable just because of clock resolution.
  state.resolvedWindows = duration >= opts.warmup_window / 2 ? state.resolvedWindows + 1 : 0;
  state.single = median;
  state.stable = false;
  if (state.resolvedWindows >= samples.length) {
    for (let i = 0; i < previous.length; i++)
      previous[i] = samples[(state.head + i) % samples.length];
    previous.sort();
    state.stable = !shifted(previous, recent, opts.warmup_tolerance, recent.length >> 2);
  } else if (state.resolvedWindows >= recent.length) {
    state.stable = recent[count - 1] - recent[0] <= median * opts.warmup_tolerance;
  }
  state.settledAt = state.stable && now >= state.settled ? state.settledAt || now : 0;
  state.iterations = Math.max(
    1,
    Math.min(
      state.iterations * 2,
      Math.ceil(opts.warmup_window / Math.max(single, 1)),
      opts.batch_max
    )
  );
  return state;
}
