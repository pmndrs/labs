import { frameCalibration } from './calibration.ts';
import { frameCalibrationWarning } from './bench/diagnostics.ts';
import type { FrameProfile } from './bench/frames.ts';
import type { BenchKey, SkippedBench } from './compare.ts';
import { frameObservations } from './frame-summary.ts';
import { changeVerdict, mean, permutationTest, type ClassifyOptions, type Verdict } from './stats.ts';

export interface FrameComparison {
  kind: 'frames';
  key: BenchKey;
  baseline: FrameProfile;
  candidate: FrameProfile;
  baselineMs: number;
  candidateMs: number;
  differenceMs: number;
  change: number | null;
  paired: boolean;
  exact: boolean;
  p: number;
  verdict: Verdict;
  calibration: ReturnType<typeof frameCalibration>;
  warnings: string[];
}

/** Explore other measurements only after the recorded comparison has passed the replay checks. */
export function frameMetrics(primary: FrameComparison, options: Required<ClassifyOptions>) {
  const metrics: FrameProfile['metric'][] = ['stutter', 'interval', 'work', 'gpu'];
  const comparisons: FrameComparison[] = [];
  for (const metric of metrics) {
    if (metric === primary.baseline.metric) {
      comparisons.push(primary);
      continue;
    }
    const result = compareFrames(
      primary.key,
      { ...primary.baseline, metric },
      { ...primary.candidate, metric },
      options,
      [],
      primary.paired
    );
    if (result.kind === 'frames') {
      result.warnings = [...new Set([...primary.warnings, ...result.warnings])];
      comparisons.push(result);
    }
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
  const { metric } = baseline;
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
  const a = frameObservations(baseline);
  if (typeof a === 'string') return skip('baseline ✦ ' + a);
  const b = frameObservations(candidate);
  if (typeof b === 'string') return skip('candidate ✦ ' + b);
  const calibration = frameCalibration(baseline, candidate, paired);
  const warning = frameCalibrationWarning(calibration);
  if (warning) warnings.push(warning);
  const baselineMs = mean(a);
  const candidateMs = mean(b);
  const differenceMs = candidateMs - baselineMs;
  const change = baselineMs ? differenceMs / baselineMs : null;
  const { p, minimum, exact } = permutationTest(a, b, paired);
  const threshold = options.minDelta * (metric === 'stutter' ? 1000 / baseline.hz : baselineMs);
  const insufficient = minimum > options.alpha || Math.min(a.length, b.length) < 2;
  if (insufficient) warnings.push('too few replays for the requested significance level');
  const verdict = insufficient
    ? 'inconclusive'
    : changeVerdict(differenceMs, p, { alpha: options.alpha, minDelta: threshold });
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
    verdict,
    calibration,
    warnings,
  };
}
