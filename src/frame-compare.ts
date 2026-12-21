import { milliseconds } from './bench/measurements.ts';
import { frameCalibration } from './calibration.ts';
import { frameCalibrationWarning } from './bench/diagnostics.ts';
import type { FrameProfile } from './bench/frames.ts';
import type { BenchKey, SkippedBench } from './compare.ts';
import { frameObservations } from './frame-summary.ts';
import {
  changeVerdict,
  mean,
  permutationEquivalence,
  permutationTest,
  type ClassifyOptions,
  type Verdict,
} from './stats.ts';

interface ReplayContext {
  key: BenchKey;
  paired: boolean;
  calibration: ReturnType<typeof frameCalibration>;
  replayWarnings: string[];
}

export interface FrameComparison extends ReplayContext {
  kind: 'frames';
  baseline: FrameProfile;
  candidate: FrameProfile;
  baselineMs: number;
  candidateMs: number;
  differenceMs: number;
  change: number | null;
  exact: boolean;
  p: number;
  marginMs: number;
  equivalenceP?: number;
  verdict: Verdict;
  warnings: string[];
}

/** Explore other measurements only after the recorded comparison has passed the replay checks. */
export function frameMetrics(primary: FrameComparison, options: Required<ClassifyOptions>) {
  const metrics: FrameProfile['metric'][] = ['stutter', 'interval', 'work', 'gpu'];
  for (const [name, column] of Object.entries(primary.baseline.traces[0].measurements ?? {}))
    if (milliseconds(column.unit)) metrics.push(name);
  const comparisons: FrameComparison[] = [];
  for (const metric of metrics) {
    if (metric === primary.baseline.metric) {
      comparisons.push(primary);
      continue;
    }
    const result = compareMetric(
      primary,
      { ...primary.baseline, metric },
      { ...primary.candidate, metric },
      options
    );
    if (result.kind === 'frames') comparisons.push(result);
  }
  return comparisons;
}

export function compareFrames(
  key: BenchKey,
  baseline: FrameProfile,
  candidate: FrameProfile,
  options: Required<ClassifyOptions>,
  warnings: string[],
  expectPairs: boolean
): FrameComparison | SkippedBench {
  const skip = (reason: string): SkippedBench => ({ kind: 'skipped', key, reason });
  const paired =
    baseline.traces.length === candidate.traces.length &&
    baseline.traces.every((t, i) => !!t.pair && t.pair === candidate.traces[i].pair);
  if (expectPairs && !paired)
    return skip('Missing matched frame replays for an interleaved comparison');
  if (!paired) {
    const pairs = new Set(baseline.traces.flatMap((t) => (t.pair ? [t.pair] : [])));
    if (candidate.traces.some((t) => t.pair && pairs.has(t.pair)))
      return skip('Frame replays are only partially paired');
  }
  const calibration = frameCalibration(baseline, candidate, paired);
  const warning = frameCalibrationWarning(calibration);
  const replayWarnings = warning ? [...warnings, warning] : warnings;
  return compareMetric({ key, paired, calibration, replayWarnings }, baseline, candidate, options);
}

/** Metrics share replay checks. Each has its own evidence and verdict. */
function compareMetric(
  { key, paired, calibration, replayWarnings }: ReplayContext,
  baseline: FrameProfile,
  candidate: FrameProfile,
  options: Required<ClassifyOptions>
): FrameComparison | SkippedBench {
  const { metric } = baseline;
  const a = frameObservations(baseline);
  if (typeof a === 'string') return { kind: 'skipped', key, reason: 'baseline ✦ ' + a };
  const b = frameObservations(candidate);
  if (typeof b === 'string') return { kind: 'skipped', key, reason: 'candidate ✦ ' + b };
  const warnings = [...replayWarnings];
  const baselineMs = mean(a);
  const candidateMs = mean(b);
  const differenceMs = candidateMs - baselineMs;
  const change = baselineMs ? differenceMs / baselineMs : null;
  const { p, minimum, exact } = permutationTest(a, b, paired);
  const marginMs = options.minDelta * (metric === 'stutter' ? 1000 / baseline.hz : baselineMs);
  const insufficient = minimum > options.alpha || Math.min(a.length, b.length) < 2;
  const equivalenceP =
    !insufficient && Math.abs(differenceMs) < marginMs
      ? permutationEquivalence(a, b, paired, marginMs)
      : undefined;
  const verdict = insufficient
    ? 'inconclusive'
    : changeVerdict(
        differenceMs,
        p,
        { alpha: options.alpha, minDelta: marginMs },
        equivalenceP !== undefined && equivalenceP <= options.alpha
      );
  if (insufficient) warnings.push('too few replays for the requested significance level');
  else if (equivalenceP !== undefined && verdict === 'inconclusive')
    warnings.push('too much variation to rule out a meaningful change');
  return {
    kind: 'frames',
    key,
    baseline,
    candidate,
    baselineMs,
    candidateMs,
    differenceMs,
    change,
    paired,
    exact,
    p,
    marginMs,
    equivalenceP,
    verdict,
    calibration,
    replayWarnings,
    warnings,
  };
}
