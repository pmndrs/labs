import type { MeasureOptions } from '../types.ts';

type Options = Required<
  Pick<MeasureOptions, 'warmup_samples' | 'warmup_window' | 'warmup_tolerance' | 'batch_max'>
>;

/**
 * Warm-up state owned by the caller and updated in place. `samples` is a ring
 * of the most recent per-call window costs and `sorted` is scratch for ranking
 * them, both sized once to `warmup_samples`. Agreeing windows end the warm-up
 * only after `settled`, since timings can agree for a while before the engine
 * finishes optimizing.
 */
export function createWarmup(deadline: number, capacity: number, settled = 0) {
  return {
    iterations: 1,
    single: 0,
    deadline,
    settled,
    samples: new Float64Array(Math.max(1, capacity)),
    sorted: new Float64Array(Math.max(1, capacity)),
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

/** The final timing windows were long enough to measure and their per-call costs varied. */
export function isWarmupUnsettled(
  state: WarmupState,
  opts: Pick<Options, 'warmup_samples'>
): boolean {
  return opts.warmup_samples > 0 && !state.stable && state.resolvedWindows >= opts.warmup_samples;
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

  const capacity = state.samples.length;
  state.samples[state.head] = single;
  state.head = (state.head + 1) % capacity;
  if (state.count < capacity) state.count++;

  // Insertion sort, the window holds only a handful of values.
  const count = state.count;
  const sorted = state.sorted;
  for (let i = 0; i < count; i++) {
    const value = state.samples[i];
    let j = i - 1;
    while (j >= 0 && sorted[j] > value) {
      sorted[j + 1] = sorted[j];
      j--;
    }
    sorted[j + 1] = value;
  }
  const median = sorted[(count / 2) | 0];

  // Short windows can appear stable just because of clock resolution.
  state.resolvedWindows = duration >= opts.warmup_window / 2 ? state.resolvedWindows + 1 : 0;
  state.single = median;
  state.stable =
    state.resolvedWindows >= opts.warmup_samples &&
    sorted[count - 1] - sorted[0] <= median * opts.warmup_tolerance;
  // The moment the windows first agreed, forgotten again if they diverge.
  state.settledAt = !state.stable ? 0 : state.settledAt || now;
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
