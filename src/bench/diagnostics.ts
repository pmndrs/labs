import type { GcMode, OptimizationStats, OptimizationTier, Stats } from './types.ts';
import { timingProblem } from '../stats.ts';
import { formatNs } from '../utils/units.ts';

/** Compare timings with the empty benchmark measured in the same mode. */
export function isLikelyOptimizedOut(
  stats: Pick<Stats, 'kind' | 'avg' | 'clockFloor'>,
  gcMode: GcMode,
  noop?: Partial<Record<'fn' | 'fn_gc', Pick<Stats, 'avg'>>>
): boolean {
  if (stats.kind === 'gpu' || stats.clockFloor !== undefined) return false;
  const mode = gcMode === true || gcMode === 'inner' ? 'fn_gc' : 'fn';
  return stats.avg < 1.42 * (noop?.[mode]?.avg ?? 0);
}

/** Only a verified increase between endpoints is a promotion. */
export function isTierPromotion(
  start: OptimizationTier | null | undefined,
  end: OptimizationTier | null | undefined
): boolean {
  const ranks: Record<OptimizationTier, number> = {
    Ignition: 0,
    Sparkplug: 1,
    Maglev: 2,
    TurboFan: 3,
    LLInt: 0,
    Baseline: 1,
    DFG: 2,
    FTL: 3,
  };
  return !!start && !!end && ranks[end] > ranks[start];
}

export function lateOptimizationWarning(optimization?: OptimizationStats): string | undefined {
  if (!optimization?.benchmarkEnd) return;
  for (const [index, end] of optimization.benchmarkEnd.entries()) {
    const start = optimization.benchmark?.[index]?.tier;
    if (isTierPromotion(start, end)) return `${start} → ${end}`;
  }
}

/** Count verified endpoint pairs. Single observations cannot establish a split. */
export function samplingTiers(optimization: Stats['optimization']) {
  const groups = new Map<string, number>();
  const observed = new Set<string>();
  const total = Math.max(
    optimization?.benchmark?.length ?? 0,
    optimization?.benchmarkEnd?.length ?? 0
  );
  for (let index = 0; index < total; index++) {
    const start = optimization?.benchmark?.[index]?.tier;
    const end = optimization?.benchmarkEnd?.[index];
    const tier = start ?? end;
    if (!tier) continue;
    observed.add(tier);
    const deopt = optimization?.deoptimized?.[index];
    if ((!start || !end) && !deopt) continue;
    const pair = start && end && start !== end ? `${start} → ${end}` : tier;
    const label = deopt ? `${pair} (${deopt === 'harness' ? 'loop deopt' : 'deopt'})` : pair;
    groups.set(label, (groups.get(label) ?? 0) + 1);
  }
  if (groups.size > 1)
    return [...groups]
      .sort((a, b) => b[1] - a[1])
      .map(([label, count]) => `${label} (${count}/${total})`);
  const summary =
    [...groups.keys()].find((label) => label.includes('deopt')) ??
    lateOptimizationWarning(optimization) ??
    [...groups.keys()].find((label) => label.includes(' → ')) ??
    [...observed].join(' / ');
  return summary ? [summary] : [];
}

function optimizationWarning(optimization?: OptimizationStats) {
  const tiers = samplingTiers(optimization);
  if (tiers.length > 1) return { problem: 'mixed-tiers', message: tiers.join('  ') } as const;
  if (optimization?.deoptimized?.includes('workload'))
    return { problem: 'deoptimized', message: 'TurboFan deoptimized during sampling' } as const;
  if (optimization?.deoptimized?.includes('harness'))
    return { problem: 'deoptimized', message: 'Sampling loop deoptimized during timing' } as const;
  const promotion = lateOptimizationWarning(optimization);
  if (promotion) return { problem: 'late-optimization', message: promotion } as const;
  if (optimization?.mode !== 'prepared') return;
  for (const [index, end] of (optimization.benchmarkEnd ?? []).entries()) {
    const start = optimization?.benchmark?.[index]?.tier;
    if (isTierPromotion(end, start))
      return { problem: 'tier-drop', message: `${start} → ${end}` } as const;
  }
  if (
    optimization.target === 'TurboFan' &&
    optimization.benchmark?.some((s) => s && s.tier !== 'TurboFan')
  )
    return {
      problem: 'target-not-reached',
      message: 'TurboFan not reached before sampling',
    } as const;
  if (
    optimization.target === 'TurboFan' &&
    optimization.workload.some((s, i) => s && s.tier !== 'TurboFan' && !optimization.benchmark?.[i])
  ) {
    return {
      problem: 'target-not-reached',
      message: 'Workload entry did not reach TurboFan',
    } as const;
  }
}

type Timing = Pick<
  Stats,
  'warmup' | 'unsettled' | 'timingShift' | 'clockFloor' | 'optimization' | 'blocks'
>;

/** An older file or a short block may lack evidence about stability during sampling. */
export function steadyState(stats: Timing) {
  return (
    !!stats.warmup &&
    (!stats.warmup.blocks || stats.warmup.blocks.settled === stats.warmup.blocks.total) &&
    !stats.unsettled &&
    stats.timingShift === false &&
    stats.clockFloor === undefined &&
    !timingProblem(stats.blocks?.medians ?? [])
  );
}

/** Count GPU calibration readings more than ten percent below the fastest one. */
export function gpuClockShifts(stats: { blocks?: { freqs: number[] } }): number {
  const rates = stats.blocks?.freqs ?? [];
  const top = Math.max(...rates);
  return rates.filter((rate) => rate < top * 0.9).length;
}

export function samplingWarnings(stats?: Timing & Pick<Stats, 'kind' | 'varyingOutput'>) {
  if (!stats) return [];
  const warnings = [];
  if (stats.varyingOutput) {
    warnings.push({ problem: 'nondeterministic', message: 'results change between runs' } as const);
  }
  const problem = timingProblem(stats.blocks?.medians ?? []);
  if (problem) warnings.push({ problem: 'invalid-timing', message: problem } as const);
  if (stats.clockFloor !== undefined) {
    warnings.push({
      problem: 'clock-resolution',
      message: `sample median below the calibrated clock minimum (${formatNs(stats.clockFloor)})`,
    } as const);
  }
  const tier = optimizationWarning(stats.optimization);
  if (tier) warnings.push(tier);
  const blocks = stats.warmup?.blocks;
  if (stats.unsettled || (blocks && blocks.settled < blocks.total)) {
    warnings.push({
      problem: 'unsettled',
      message: blocks
        ? `warm-up settled in ${blocks.settled}/${blocks.total} blocks`
        : 'warm-up did not establish stable timings',
    } as const);
  }
  if (stats.timingShift) {
    warnings.push({ problem: 'timing-shift', message: 'timings shifted during sampling' } as const);
  }
  if (stats.kind === 'gpu' && stats.blocks?.freqs.length) {
    const shifted = gpuClockShifts(stats);
    const total = stats.blocks.freqs.length;
    if (shifted * 2 >= total) {
      warnings.push({
        problem: 'gpu-clock',
        message: `GPU calibration varied (${shifted}/${total} blocks)`,
      } as const);
    }
  }
  return warnings;
}

export function samplingWarning(stats?: Timing & Pick<Stats, 'kind' | 'varyingOutput'>) {
  const warnings = samplingWarnings(stats);
  if (warnings.length)
    return {
      problem: warnings[0].problem,
      message: warnings.map((warning) => warning.message).join(' ✦ '),
    };
}
