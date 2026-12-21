import { measurementSchema } from './bench/measurements.ts';
import { frameComparisonReport } from './bench/format/frames.ts';
import { compareFrames, type FrameComparison } from './frame-compare.ts';
import { replayMismatch, type FrameProfile } from './bench/frames.ts';
import { samplingWarnings } from './bench/diagnostics.ts';
import { snapshotsDiffer } from './bench/lib/snapshot.ts';
import {
  formatGcCost,
  formatGcEvents,
  formatGcSpike,
  gcLabel,
  observedGcCost,
} from './bench/format/gc.ts';
import { caseId, type GcStats, type Snapshot, isAssertionError } from './bench/types.ts';
import type { LabsConfig } from './config.ts';
import { renderDistributions } from './histogram.ts';
import { type ClassifyOptions, type Verdict, classify, median, type TimeEstimate } from './stats.ts';
import { type FreqSample, type GitInfo, type SavedResult, arePaired } from './store.ts';
import { cpuCalibration, pairedFreqDrift, CPU_DRIFT_LIMIT } from './calibration.ts';
import { gitHint } from './cli/utils.ts';
import { BOLD, CYAN, DARK_GRAY, DIM, GRAY, GREEN, RED, RESET, WHITE, YELLOW } from './utils/ansi.ts';
import { formatDelta, formatP, formatTime, visibleLength } from './utils/format.ts';
import { formatBytes } from './utils/units.ts';

// ─── Check infrastructure ────────────────────────────────────────────────────

type CheckResult = { ok: true } | { ok: false; reason: string };

type EnvironmentCheck = (baseline: SavedResult, candidate: SavedResult) => CheckResult;

// ─── Environment checks ──────────────────────────────────────────────────────

// The shorter per-block probes have a different calibration offset.
// Compare them separately from the two long readings for each file.
function medianFreq(freqs: FreqSample[]): number {
  if (freqs.length === 0) return 0;
  const all = freqs.flatMap((s) => [s.runFreq, s.postFreq]);
  return median(all);
}

export const checkHardwareMatch: EnvironmentCheck = (baseline, candidate) => {
  const hw1 = baseline.hardware;
  const hw2 = candidate.hardware;
  const mismatches: string[] = [];
  if (hw1.cpu !== hw2.cpu) mismatches.push(`CPU: "${hw1.cpu}" vs "${hw2.cpu}"`);
  if (hw1.arch !== hw2.arch) mismatches.push(`arch: ${hw1.arch} vs ${hw2.arch}`);
  if (hw1.runtime !== hw2.runtime && hw1.runtime !== 'mixed' && hw2.runtime !== 'mixed')
    mismatches.push(`runtime: ${hw1.runtime} vs ${hw2.runtime}`);
  if (mismatches.length > 0) return { ok: false, reason: mismatches.join(', ') };
  return { ok: true };
};

// ─── Environment warnings (non-blocking) ─────────────────────────────────────

type EnvironmentWarning = (baseline: SavedResult, candidate: SavedResult) => string[];

function assessClock(baseline: SavedResult, candidate: SavedResult, paired: boolean) {
  let stable = true;
  const warnings: string[] = [];
  const bFreqs = baseline.environment?.freqs ?? [];
  const cFreqs = candidate.environment?.freqs ?? [];

  // The two sides of an interleaved run drift together, so only the drift
  // between their paired blocks counts. Other runs are judged on their own.
  if (paired) {
    const drift = pairedFreqDrift(bFreqs, cFreqs);
    stable = drift <= CPU_DRIFT_LIMIT;
    if (!stable)
      warnings.push(`CPU calibration drifted ${(drift * 100).toFixed(1)}% between paired blocks`);
  } else {
    for (const [side, freqs] of [
      ['baseline', bFreqs],
      ['candidate', cFreqs],
    ] as const) {
      const { stable: steady, cpuSpeedVaried } = cpuCalibration(freqs);
      stable &&= steady;
      if (!steady)
        warnings.push(
          `${side} CPU calibration drifted ${(cpuSpeedVaried * 100).toFixed(1)}% during its run`
        );
    }
  }

  const medians = (result: SavedResult, samples: FreqSample[]) => {
    const { runtime, freq } = result.hardware;
    if (!samples.length) return new Map([[runtime, freq]]);
    const groups = Map.groupBy(samples, (s) => s.runtime ?? runtime);
    return new Map(Array.from(groups, ([name, group]) => [name, medianFreq(group)]));
  };
  const candidateRates = medians(candidate, cFreqs);
  for (const [runtime, bFreq] of medians(baseline, bFreqs)) {
    const cFreq = candidateRates.get(runtime);
    if (!cFreq || bFreq <= 0) continue;
    const diff = Math.abs(bFreq - cFreq) / ((bFreq + cFreq) / 2);
    if (diff > CPU_DRIFT_LIMIT) {
      stable = false;
      warnings.push(`CPU calibration differs by ${(diff * 100).toFixed(1)}% between runs`);
    }
  }

  return { stable, warnings };
}

export const warnFreshRunCountMismatch: EnvironmentWarning = (baseline, candidate) => {
  const b = baseline.blocks ?? 1;
  const c = candidate.blocks ?? 1;
  if (b === c) return [];
  return [
    `runs used different block counts (baseline: ${b}, candidate: ${c}) — ` +
      `eligibility uses the actual counts and configured significance level`,
  ];
};

/** Environment checks gate timing verdicts. */
export const ENVIRONMENT_CHECKS: EnvironmentCheck[] = [checkHardwareMatch];

// ─── Data types ──────────────────────────────────────────────────────────────

export interface BenchKey {
  file: string;
  group: string;
  name: string;
}

/** Secondary metric medians and their relative change. `delta` is null when the baseline is zero. */
export interface MetricChange {
  baseline: number;
  candidate: number;
  delta: number | null;
}

export interface EligibleBench extends TimeEstimate {
  kind: 'eligible';
  metric?: string;
  key: BenchKey;
  baselineP50: number;
  candidateP50: number;
  baselineP99: number;
  candidateP99: number;
  baselineRunMedians: number[];
  candidateRunMedians: number[];
  baselineSamples: number[];
  candidateSamples: number[];
  deltaP50: number;
  deltaP99: number | null;
  warnings?: string[];
  /** Present only when both runs recorded the metric. Descriptive, no verdict. */
  gc?: MetricChange & { observed?: boolean; baselineStats?: GcStats; candidateStats?: GcStats };
  heap?: MetricChange & { source?: 'replay' };
}

export interface SkippedBench {
  kind: 'skipped';
  key: BenchKey;
  reason: string;
}

export interface MissingBench {
  kind: 'missing';
  key: BenchKey;
  presentIn: 'baseline' | 'candidate';
}

/** A candidate whose output differs from the baseline. */
export interface ChangedBench {
  kind: 'changed';
  key: BenchKey;
  baselineP50: number;
  candidateP50: number;
}

/** A benchmark or worker that failed on either side. */
export interface FailedBench {
  kind: 'failed';
  key: BenchKey;
  /** Whether the error is a failed assertion. */
  check: boolean;
  message: string;
}

export type BenchResult =
  FrameComparison | EligibleBench | SkippedBench | MissingBench | ChangedBench | FailedBench;

export interface CompareResult {
  outcome: 'failed' | 'slower' | 'incomplete' | 'passed';
  matched: number;
  baselineName: string;
  candidateName: string;
  baselineGit?: GitInfo;
  candidateGit?: GitInfo;
  hardware: SavedResult['hardware'];
  environmentFailures: string[];
  environmentWarnings: string[];
  benches: BenchResult[];
}

// ─── Trial normalization ────────────────────────────────────────────────────

type LegacyTrial = {
  alias?: string;
  groupName?: string;
  stats?: { samples?: number[]; p99?: number };
  error?: unknown;
  runs?: Array<{
    name?: string;
    skipped?: string;
    stats?: { samples?: number[]; p99?: number };
    error?: unknown;
  }>;
};

type ComparableTrial = SavedResult['files'][number]['benchmarks'][number] | LegacyTrial;

function trialRuns(trial: ComparableTrial): Array<IndexEntry & { name: string }> {
  const alias = (trial as any).alias ?? 'anonymous';
  const runs = (trial as any).runs as Array<any> | undefined;
  const parameterized = 'kind' in trial && (trial.kind === 'args' || trial.kind === 'multi-args');
  const fromStats = (name: string, stats: any, error: unknown, args?: Record<string, unknown>) => ({
    name,
    samples: Array.isArray(stats?.samples) ? stats.samples : [],
    p99: typeof stats?.p99 === 'number' ? stats.p99 : 0,
    batch: stats?.plan?.batch,
    argsDigest:
      stats?.argsDigest !== undefined
        ? stats.argsDigest
        : (stats?.frames?.args ??
          (parameterized || Object.keys(args ?? {}).length ? null : undefined)),
    frames: stats?.frames,
    metric: stats?.plan?.reported?.metric,
    reported: measurementSchema(stats?.measurements, stats?.plan),
    varyingOutput: stats?.varyingOutput,
    snapshotVariants: stats?.snapshotVariants,
    warnings: samplingWarnings(stats, true).map((warning) => warning.message),
    ...(Array.isArray(stats?.blocks?.medians) ? { runMedians: stats.blocks.medians } : {}),
    ...(Array.isArray(stats?.blocks?.freqs) ? { calibrationRates: stats.blocks.freqs } : {}),
    // Older unbatched generators and GPU passes could supply their own durations.
    clock: stats?.plan?.clock ?? (stats?.kind === 'fn' || stats?.plan?.batch ? 'cpu' : undefined),
    ...(stats?.gc && 'total' in stats.gc
      ? {
          gcValue: observedGcCost(stats.gc),
          gcObserved: true,
          gcStats: stats.gc as GcStats,
        }
      : typeof stats?.gc?.p50 === 'number'
        ? { gcValue: stats.gc.p50, gcObserved: false }
        : {}),
    ...(typeof stats?.heap?.p50 === 'number' ? { heapP50: stats.heap.p50 } : {}),
    ...(stats?.heap?.source === 'replay' ? { heapSource: 'replay' as const } : {}),
    ...(stats?.snapshot !== undefined ? { snapshot: stats.snapshot } : {}),
    ...(error !== undefined ? { error } : {}),
  });

  if (Array.isArray(runs) && runs.length > 0) {
    return runs.map((run) => ({
      ...fromStats(run?.name ?? alias, run?.stats, run?.error, run?.args),
      skipped: run?.skipped,
    }));
  }

  return [fromStats(alias, (trial as any).stats, (trial as any).error)];
}

function errorMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

// ─── Index helpers ───────────────────────────────────────────────────────────

interface IndexEntry {
  skipped?: string;
  argsDigest?: string | null;
  frames?: FrameProfile;
  reported?: string;
  metric?: string;
  p99: number;
  samples: number[];
  clock?: 'cpu' | 'gpu';
  batch?: boolean;
  warnings: string[];
  runMedians?: number[];
  calibrationRates?: number[];
  gcValue?: number;
  gcObserved?: boolean;
  gcStats?: GcStats;
  heapP50?: number;
  heapSource?: 'replay';
  snapshot?: Snapshot;
  snapshotVariants?: Snapshot[];
  varyingOutput?: boolean;
  error?: unknown;
}

function outputChanged(base: IndexEntry, run: IndexEntry, tolerance: number) {
  const expected = base.snapshot;
  if (!base.frames) {
    return (
      expected !== undefined &&
      run.snapshot !== undefined &&
      snapshotsDiffer(expected, run.snapshot, tolerance)
    );
  }

  // Tolerance is not transitive. Check both sets of replays against one baseline.
  return [base, run].some(({ snapshot, snapshotVariants, varyingOutput }) => {
    if (!snapshotVariants && varyingOutput) return true;
    if (expected === undefined || snapshot === undefined) return expected !== snapshot;
    return (
      snapshotsDiffer(expected, snapshot, tolerance) ||
      snapshotVariants?.some((other) => snapshotsDiffer(expected, other, tolerance))
    );
  });
}

function metricChange(baseline?: number, candidate?: number): MetricChange | undefined {
  if (baseline === undefined || candidate === undefined) return undefined;
  return {
    baseline,
    candidate,
    delta: baseline !== 0 ? (candidate - baseline) / Math.abs(baseline) : null,
  };
}

/** Median block time, or pooled median for legacy results. */
function typicalTime(entry: IndexEntry): number {
  if (entry.runMedians?.length) return median(entry.runMedians);
  return entry.samples.length ? median(entry.samples) : 0;
}

interface IndexedCase extends IndexEntry {
  runtime?: string | null;
  key: BenchKey;
  duplicate?: boolean;
}

function buildIndex(result: SavedResult | undefined) {
  const cases = new Map<string, IndexedCase>();
  for (const { file, benchmarks, context } of result?.files ?? []) {
    for (const trial of benchmarks) {
      for (const run of trialRuns(trial)) {
        const id = caseId(trial.groupName, run.name, file);
        const previous = cases.get(id);
        if (previous) {
          previous.duplicate = true;
          previous.error ??= run.error;
        } else {
          const key = { file, group: trial.groupName ?? trial.alias, name: run.name };
          cases.set(id, { key, ...run, runtime: context?.runtime ?? result?.hardware.runtime });
        }
      }
    }
  }
  return cases;
}

/** Report when adjusting for calibration changes the verdict on observed times. */
function calibrationSensitive(
  base: IndexEntry,
  candidate: IndexEntry,
  timeVerdict: Verdict,
  opts: ClassifyOptions
): string | undefined {
  const baselineRates = base.calibrationRates;
  const candidateRates = candidate.calibrationRates;
  const usable = (runMedians?: number[], calibrationRates?: number[]) =>
    runMedians &&
    calibrationRates &&
    calibrationRates.length === runMedians.length &&
    calibrationRates.every((rate) => Number.isFinite(rate) && rate > 0);
  if (!usable(base.runMedians, baselineRates) || !usable(candidate.runMedians, candidateRates))
    return undefined;

  const baselineRate = median(baselineRates!);
  const candidateRate = median(candidateRates!);
  const rateDiff = Math.abs(baselineRate - candidateRate) / ((baselineRate + candidateRate) / 2);
  // Differences below two percent are typical probe noise.
  if (rateDiff <= 0.02) return undefined;

  const normalizedTimes = (runMedians: number[], calibrationRates: number[]) =>
    runMedians.map((runMedian, i) => runMedian * calibrationRates[i]);
  const normalizedVerdict = classify(
    normalizedTimes(base.runMedians!, baselineRates!),
    normalizedTimes(candidate.runMedians!, candidateRates!),
    opts
  ).verdict;
  if (normalizedVerdict === 'skipped' || normalizedVerdict === timeVerdict) return undefined;

  return `${base.clock === 'gpu' ? 'GPU' : 'CPU'} calibration changed (${baselineRate.toFixed(2)} → ${candidateRate.toFixed(2)}). Adjusted timings would be ${normalizedVerdict}.`;
}

// ─── Core comparison ─────────────────────────────────────────────────────────

function checkWorkload(
  base: IndexedCase,
  run: IndexedCase,
  tolerance: number
): SkippedBench | ChangedBench | undefined {
  const { key } = run;
  const skip = (reason: string): SkippedBench => ({ kind: 'skipped', key, reason });
  if (run.duplicate || base.duplicate)
    return skip('Ambiguous benchmark identity ✦ duplicate case in ' + key.file);
  if (base.argsDigest === null || run.argsDigest === null)
    return skip('Cannot verify benchmark arguments');
  if (base.frames || run.frames) {
    if (!base.frames || !run.frames)
      return skip('Cannot compare a frame replay with a microbenchmark');
    const mismatch = replayMismatch(base.frames, run.frames);
    if (mismatch) return skip('Frame replay differs ✦ ' + mismatch);
  } else if (base.argsDigest !== run.argsDigest) return skip('Benchmark arguments differ');

  if (base.metric !== run.metric || base.reported !== run.reported)
    return skip('Reported GPU workload or measurements differ');

  if (outputChanged(base, run, tolerance)) {
    return {
      kind: 'changed',
      key,
      baselineP50: typicalTime(base),
      candidateP50: typicalTime(run),
    };
  }
  if (
    [base, run].some(
      (side) =>
        side.frames &&
        side.frames.traces.length > 1 &&
        side.snapshot !== undefined &&
        !side.snapshotVariants
    )
  )
    return skip('Only the first replay output was saved. Record the scene again.');
}

function compareTimings(
  base: IndexedCase,
  run: IndexedCase,
  config: LabsConfig,
  paired: boolean
): BenchResult {
  const { key } = run;
  const skip = (reason: string): SkippedBench => ({ kind: 'skipped', key, reason });
  if (base.runtime !== run.runtime)
    return skip(`Benchmark runtime differs (${base.runtime} vs ${run.runtime})`);
  if (!base.frames && (!base.clock || !run.clock))
    return skip('Cannot verify the timing source ✦ record the benchmark again');
  if (base.clock !== run.clock) return skip('Cannot compare CPU and GPU timings');
  if (
    !!(base.gcStats && base.gcStats.source !== 'replay') !==
    !!(run.gcStats && run.gcStats.source !== 'replay')
  )
    return skip('GC observation during sampling differs between runs');
  if (base.batch !== undefined && run.batch !== undefined && base.batch !== run.batch)
    return skip(
      `sampling changed from ${base.batch ? 'batched to unbatched' : 'unbatched to batched'}. Pin the same mode with .batch() to compare timings.`
    );

  const warnings: string[] = [];
  const shared = base.warnings.filter((message) => run.warnings.includes(message));
  if (shared.length) warnings.push(`both runs ✦ ${shared.join(' ✦ ')}`);
  for (const [side, entry] of [
    ['baseline', base],
    ['candidate', run],
  ] as const) {
    const unique = entry.warnings.filter((message) => !shared.includes(message));
    if (unique.length) warnings.push(`${side} ✦ ${unique.join(' ✦ ')}`);
  }
  const opts = { alpha: config.alpha, minDelta: config.minDelta };
  if (base.frames && run.frames)
    return compareFrames(key, base.frames, run.frames, opts, warnings, paired);

  const baselineRunMedians = base.runMedians ?? [];
  const candidateRunMedians = run.runMedians ?? [];
  const time = classify(baselineRunMedians, candidateRunMedians, opts);
  if (time.verdict === 'skipped') {
    return skip(time.reason);
  }

  const baselineMedian = median(baselineRunMedians);
  const candidateMedian = median(candidateRunMedians);
  const calibration = calibrationSensitive(base, run, time.verdict, opts);
  if (calibration) warnings.push(calibration);

  const gc =
    base.gcObserved === run.gcObserved &&
    base.gcStats?.source === run.gcStats?.source &&
    base.gcStats?.durationKind === run.gcStats?.durationKind
      ? metricChange(base.gcValue, run.gcValue)
      : undefined;
  const heap =
    base.heapSource === run.heapSource ? metricChange(base.heapP50, run.heapP50) : undefined;
  return {
    kind: 'eligible',
    ...(run.metric ? { metric: run.metric } : {}),
    key,
    baselineP50: baselineMedian,
    candidateP50: candidateMedian,
    baselineP99: base.p99,
    candidateP99: run.p99,
    baselineRunMedians,
    candidateRunMedians,
    baselineSamples: base.samples,
    candidateSamples: run.samples,
    deltaP50: candidateMedian / baselineMedian - 1,
    deltaP99: base.p99 > 0 && run.p99 > 0 ? run.p99 / base.p99 - 1 : null,
    ...time,
    ...(warnings.length ? { warnings } : {}),
    ...(gc
      ? {
          gc: run.gcObserved
            ? {
                ...gc,
                observed: true,
                baselineStats: base.gcStats,
                candidateStats: run.gcStats,
              }
            : gc,
        }
      : {}),
    ...(heap ? { heap: { ...heap, ...(run.heapSource ? { source: run.heapSource } : {}) } } : {}),
  };
}

/** Correctness failures and measured regressions take precedence over missing evidence. */
function outcome(benches: BenchResult[], stable: boolean): CompareResult['outcome'] {
  if (benches.some((b) => b.kind === 'changed' || b.kind === 'failed')) return 'failed';
  if (benches.some((b) => (b.kind === 'eligible' || b.kind === 'frames') && b.verdict === 'slower'))
    return 'slower';
  if (!stable || !benches.length) return 'incomplete';
  for (const bench of benches) {
    if (bench.kind === 'missing' || bench.kind === 'skipped') return 'incomplete';
    if (bench.kind === 'frames' && !bench.calibration.stable) return 'incomplete';
    if ((bench.kind === 'eligible' || bench.kind === 'frames') && bench.verdict === 'inconclusive')
      return 'incomplete';
  }
  return 'passed';
}

export type ComparisonInput = SavedResult | { name: string; unavailable: string };

/** Account for every selected case. Eligibility only gates speed verdicts. */
export function compare(
  baseline: ComparisonInput,
  candidate: ComparisonInput,
  config: LabsConfig
): CompareResult {
  const a = 'files' in baseline ? baseline : undefined;
  const b = 'files' in candidate ? candidate : undefined;
  const before = buildIndex(a);
  const after = buildIndex(b);
  const paired = !!(a && b && arePaired(a, b));
  const environmentFailures: string[] = [];
  const environmentWarnings: string[] = [];
  const benches: BenchResult[] = [];
  let stable = true;
  for (const [side, input] of [
    ['baseline', baseline],
    ['candidate', candidate],
  ] as const) {
    if ('unavailable' in input) {
      environmentFailures.push(input.unavailable);
      continue;
    }
    for (const { file, error } of input.crashes ?? []) {
      benches.push({
        kind: 'failed',
        key: { file, group: '', name: 'worker' },
        check: false,
        message: side + ' ✦ ' + error,
      });
    }
  }
  if (a && b && before.size && after.size) {
    for (const check of ENVIRONMENT_CHECKS) {
      const result = check(a, b);
      if (!result.ok) environmentFailures.push(result.reason);
    }
    const clock = assessClock(a, b, paired);
    stable = clock.stable;
    environmentWarnings.push(...clock.warnings, ...warnFreshRunCountMismatch(a, b));
  }
  let matched = 0;
  const account = (key: BenchKey, base: IndexedCase | undefined, run: IndexedCase | undefined) => {
    if (base && run && !base.duplicate && !run.duplicate) matched++;
    if (base?.error !== undefined || run?.error !== undefined) {
      const errors = [];
      if (base?.error !== undefined) errors.push('baseline ✦ ' + errorMessage(base.error));
      if (run?.error !== undefined) errors.push('candidate ✦ ' + errorMessage(run.error));
      benches.push({
        kind: 'failed',
        key,
        check: isAssertionError(base?.error) || isAssertionError(run?.error),
        message: errors.join(' ✦ '),
      });
    } else if (base?.skipped || run?.skipped) {
      const reason = [
        base?.skipped && 'baseline ✦ ' + base.skipped,
        run?.skipped && 'candidate ✦ ' + run.skipped,
      ]
        .filter(Boolean)
        .join(' ✦ ');
      benches.push({ kind: 'skipped', key, reason });
    } else if (base && run) {
      const issue = checkWorkload(base, run, config.snapshotTolerance);
      if (issue) benches.push(issue);
      else if (!environmentFailures.length) benches.push(compareTimings(base, run, config, paired));
    } else if (a && b) {
      benches.push({ kind: 'missing', key, presentIn: base ? 'baseline' : 'candidate' });
    }
  };
  for (const [id, base] of before) if (!after.has(id)) account(base.key, base, undefined);
  for (const [id, run] of after) account(run.key, before.get(id), run);
  return {
    baselineName: baseline.name,
    candidateName: candidate.name,
    ...(a?.git ? { baselineGit: a.git } : {}),
    ...(b?.git ? { candidateGit: b.git } : {}),
    hardware: a?.hardware ?? b?.hardware ?? { cpu: null, arch: null, runtime: null, freq: 0 },
    environmentFailures,
    environmentWarnings,
    matched,
    benches,
    outcome: outcome(benches, stable),
  };
}

export function comparisonExitCode(result: CompareResult, failOnSlower: boolean): 0 | 1 | 2 {
  if (result.outcome === 'failed') return 1;
  if (!failOnSlower) return 0;
  if (result.outcome === 'slower') return 1;
  return result.outcome === 'incomplete' ? 2 : 0;
}

// ─── Report formatting ───────────────────────────────────────────────────────

/** Percent change with one decimal, dropped past 1000% so it stays inside its column. */
function formatChange(delta: number): string {
  const pct = delta * 100;
  if (Math.abs(pct) >= 1000) return `${pct > 0 ? '+' : ''}${pct.toFixed(0)}%`;
  return formatDelta(delta);
}

function deltaColor(delta: number, significant: boolean): string {
  if (!significant) return DIM;
  return delta < 0 ? GREEN : delta > 0 ? RED : DIM;
}

function verdictStyle(verdict: Verdict): { color: string; symbol: string } {
  if (verdict === 'faster') return { color: GREEN, symbol: '▲' };
  if (verdict === 'slower') return { color: RED, symbol: '▼' };
  if (verdict === 'inconclusive') return { color: YELLOW, symbol: '?' };
  return { color: GRAY, symbol: '■' };
}

// ─── Report ──────────────────────────────────────────────────────────────────

export function printCompareReport(result: CompareResult, config: LabsConfig): void {
  const side = (name: string, git?: GitInfo) => (git ? `${name} (${gitHint(git)})` : name);
  console.log(
    `\n${BOLD}${CYAN}━━ compare${RESET} ${DIM}${side(result.baselineName || 'baseline', result.baselineGit)} -> ${side(result.candidateName || 'candidate', result.candidateGit)}${RESET}`
  );
  if (result.hardware.cpu) console.log(`${DIM}${result.hardware.cpu}${RESET}`);
  const methods = [
    ...(result.benches.some((b) => b.kind === 'frames') ? ['Permutation test on replays'] : []),
    ...(result.benches.some((b) => b.kind === 'eligible') ? ['Mann-Whitney U on block medians'] : []),
  ];
  if (methods.length)
    console.log(
      `${DIM}${methods.join(' ✦ ')}   α=${config.alpha}  minΔ=${(config.minDelta * 100).toFixed(0)}%${RESET}`
    );
  console.log('');

  if (result.environmentWarnings.length > 0) {
    for (const reason of result.environmentWarnings) {
      console.log(`${YELLOW}⚠ ${reason}${RESET}`);
    }
    console.log('');
  }

  if (result.environmentFailures.length > 0) {
    console.log(`${YELLOW}⚠ ${result.outcome} ✦ cannot compare${RESET}`);
    for (const reason of result.environmentFailures) {
      console.log(`  ${DIM}✦ ${reason}${RESET}`);
    }
    console.log('');
    if (!result.benches.length) return;
  }

  const labelFor = ({ file, group, name }: BenchKey) =>
    [file, group !== name && group, name || 'anonymous'].filter(Boolean).join(' › ');
  const frames = result.benches.filter((b) => b.kind === 'frames');
  for (const bench of frames) {
    console.log(labelFor(bench.key));
    for (const warning of bench.warnings) console.log('⚠ ' + warning);
    for (const row of frameComparisonReport(bench, 72)) console.log('  ' + row);
  }
  const eligible = result.benches.filter((b): b is EligibleBench => b.kind === 'eligible');
  const changed = result.benches.filter((b): b is ChangedBench => b.kind === 'changed');
  const failed = result.benches.filter((b): b is FailedBench => b.kind === 'failed');
  const rows = result.benches.filter(
    (b): b is EligibleBench | ChangedBench => b.kind === 'eligible' || b.kind === 'changed'
  );
  const skipped = result.benches.filter((b): b is SkippedBench => b.kind === 'skipped');
  const baselineOnly = result.benches.filter(
    (b): b is MissingBench => b.kind === 'missing' && b.presentIn === 'baseline'
  );
  const candidateOnly = result.benches.filter(
    (b): b is MissingBench => b.kind === 'missing' && b.presentIn === 'candidate'
  );

  if (result.benches.length === 0) {
    console.log(`${DIM}${result.outcome} ✦ no benchmarks to compare${RESET}`);
    return;
  }

  // ── Column widths ────────────────────────────────────────────────────────

  const nameCol = Math.max(28, ...rows.map((b) => (b.key.name || b.key.group || 'anonymous').length));

  const metricTag = (label: string, value: string, delta: number | null) => {
    const change = delta === null ? '—' : formatChange(delta);
    const changeColor = delta !== null && Math.abs(delta) >= config.minDelta ? WHITE : DIM;
    return `${GRAY}${label}(${value} ${changeColor}${change}${RESET}${GRAY})${RESET}`;
  };
  const metrics = new Map(
    eligible.map((bench) => [
      bench,
      {
        gc: bench.gc
          ? metricTag(
              gcLabel(bench.gc.candidateStats, bench.gc.observed ? 'perIteration' : undefined),
              formatTime(bench.gc.candidate),
              bench.gc.delta
            )
          : '',
        heap: bench.heap
          ? metricTag(
              bench.heap.source === 'replay' ? 'heap replay' : 'heap',
              formatBytes(bench.heap.candidate, false),
              bench.heap.delta
            )
          : '',
      },
    ])
  );
  const gcCol = Math.max(17, ...Array.from(metrics.values(), (metric) => visibleLength(metric.gc)));
  const heapCol = Math.max(
    21,
    ...Array.from(metrics.values(), (metric) => visibleLength(metric.heap))
  );

  const TIME_COL = 10;
  const DELTA_COL = 7;
  const P_COL = 5;
  const CI_COL = Math.max(19, gcCol + heapCol - 2 * DELTA_COL - P_COL);

  const truncate = (s: string) =>
    s.length > nameCol ? s.slice(0, nameCol - 1) + '…' : s.padEnd(nameCol);

  const pct = (v: number) => `${v > 0 ? '+' : ''}${(v * 100).toFixed(1)}`;
  const formatCI = (low: number, high: number) => `${pct(low)}..${pct(high)}%`;

  // ── Eligible bench table ─────────────────────────────────────────────────

  if (rows.length > 0) {
    const totalWidth =
      4 +
      nameCol +
      1 +
      TIME_COL +
      1 +
      TIME_COL +
      1 +
      DELTA_COL +
      1 +
      DELTA_COL +
      1 +
      P_COL +
      1 +
      CI_COL;
    const header =
      `${GRAY}${'  ' + 'bench'.padEnd(nameCol + 2)}` +
      ` ${'baseline'.padStart(TIME_COL)}` +
      ` ${'candidate'.padStart(TIME_COL)}` +
      ` ${'change'.padStart(DELTA_COL)}` +
      ` ${'Δp99'.padStart(DELTA_COL)}` +
      ` ${'p'.padStart(P_COL)}` +
      ` ${`Δ ${(100 * (1 - config.alpha)).toFixed(0)}% CI`.padStart(CI_COL)}` +
      `${RESET}`;
    const divider = `${GRAY}${'-'.repeat(totalWidth)}${RESET}`;

    let lastFile = '';
    let lastGroup = '';
    let sawLimitedResolution = false;

    for (const bench of rows) {
      if (bench.key.file !== lastFile) {
        if (lastFile) console.log('');
        lastFile = bench.key.file;
        lastGroup = '';
        console.log(`${BOLD}${CYAN}${bench.key.file}${RESET}`);
        console.log(header);
        console.log(divider);
      }
      if (bench.key.group !== lastGroup) {
        lastGroup = bench.key.group;
        if (lastGroup && lastGroup !== bench.key.name) {
          console.log(`  ✦ ${lastGroup}`);
          console.log(`  ${DARK_GRAY}${'-'.repeat(totalWidth - 2)}${RESET}`);
        }
      }

      const rawName = bench.key.name || bench.key.group || 'anonymous';
      const name = truncate(rawName);

      if (bench.kind === 'changed') {
        const tail = 1 + DELTA_COL + 1 + DELTA_COL + 1 + P_COL + 1 + CI_COL;
        console.log(
          `  ${RED}✗${RESET} ${WHITE}${name}${RESET}` +
            ` ${GRAY}${formatTime(bench.baselineP50).padStart(TIME_COL)}${RESET}` +
            ` ${GRAY}${formatTime(bench.candidateP50).padStart(TIME_COL)}${RESET}` +
            `${RED}${'output changed'.padStart(tail)}${RESET}`
        );
        console.log('');
        continue;
      }

      const sig = bench.p <= config.alpha;
      const { color, symbol } = verdictStyle(bench.verdict);
      const neutral = bench.verdict === 'neutral' || bench.verdict === 'inconclusive';
      const changeColor = neutral ? DIM : bench.verdict === 'faster' ? GREEN : RED;
      const dp99Color = neutral || bench.deltaP99 === null ? DIM : deltaColor(bench.deltaP99, sig);
      const pColor = neutral ? DIM : WHITE;
      const hasLimitedResolution = bench.comparisonResolution > config.minDelta;
      if (hasLimitedResolution) sawLimitedResolution = true;
      const resolutionLabel = `⚠ ~±${(bench.comparisonResolution * 100).toFixed(0)}%`;

      console.log(
        `  ${color}${symbol}${RESET} ${WHITE}${name}${RESET}` +
          ` ${GRAY}${formatTime(bench.baselineP50).padStart(TIME_COL)}${RESET}` +
          ` ${GRAY}${formatTime(bench.candidateP50).padStart(TIME_COL)}${RESET}` +
          ` ${changeColor}${formatDelta(bench.hl).padStart(DELTA_COL)}${RESET}` +
          ` ${dp99Color}${(bench.deltaP99 === null ? '—' : formatDelta(bench.deltaP99)).padStart(DELTA_COL)}${RESET}` +
          ` ${pColor}${formatP(bench.p).padStart(P_COL)}${RESET}` +
          ` ${neutral ? DIM : WHITE}${formatCI(bench.ciLow, bench.ciHigh).padStart(CI_COL)}${RESET}`
      );

      if (bench.metric) console.log('    reported ' + bench.metric);
      for (const warning of bench.warnings ?? []) console.log(`    ${YELLOW}⚠ ${warning}${RESET}`);
      const dist = renderDistributions(bench.baselineSamples, bench.candidateSamples, TIME_COL);
      const resolutionMark = hasLimitedResolution
        ? `${' '.repeat(1 + DELTA_COL + 1 + DELTA_COL + 1 + P_COL + 1)}` +
          `${YELLOW}${resolutionLabel.padStart(CI_COL)}${RESET}`
        : '';

      const distLine = `${' '.repeat(4 + nameCol)} ${dist.baseline} ${dist.candidate}`;
      const metric = metrics.get(bench)!;
      if (metric.gc || metric.heap) {
        const indent = ' '.repeat(visibleLength(distLine));
        console.log(
          `${distLine}  ${metric.gc}${' '.repeat(gcCol - visibleLength(metric.gc))}  ${metric.heap}`.trimEnd()
        );
        if (hasLimitedResolution) console.log(`${indent}${resolutionMark}`);
      } else {
        console.log(`${distLine}${resolutionMark}`);
      }
      if (bench.gc?.observed) {
        for (const [side, stats] of [
          ['baseline', bench.gc.baselineStats],
          ['candidate', bench.gc.candidateStats],
        ] as const) {
          if (!stats?.count && !stats?.boundaryUncertain) continue;
          const share = formatGcCost(stats)?.share ?? '—';
          const spike = formatGcSpike(stats);
          const events = formatGcEvents(stats);
          const colored =
            stats.count && stats.maxKind
              ? events.replace(
                  spike,
                  spike.slice(0, -stats.maxKind.length) + DARK_GRAY + stats.maxKind + GRAY
                )
              : events;
          console.log(
            `${GRAY}    ${side} ${stats.durationKind === 'collection' ? 'GC activity' : 'GC'}: ${share} ✦ ${colored}${RESET}`
          );
        }
      }
      console.log('');
    }

    if (sawLimitedResolution) {
      console.log(
        `${YELLOW}⚠ Limited resolution:${RESET} ${DIM}Smaller changes may have gone undetected.${RESET}`
      );
      console.log('');
    }
  }

  // Failed benches

  if (failed.length > 0) {
    console.log(`\n${RED}failed (${failed.length})${RESET}`);
    for (const b of failed) {
      const label = labelFor(b.key);
      const how = b.check ? 'check failed' : 'error';
      console.log(`  ${RED}✗${RESET} ${label}  ${RED}${how}:${RESET} ${DIM}${b.message}${RESET}`);
    }
  }

  // ── Skipped benches ──────────────────────────────────────────────────────

  if (skipped.length > 0) {
    console.log(`\n${YELLOW}skipped (${skipped.length})${RESET}`);
    for (const b of skipped) {
      const label = labelFor(b.key);
      console.log(`  ${DIM}✦ ${label}${RESET}  ${YELLOW}${b.reason}${RESET}`);
    }
  }

  // ── Missing benches ──────────────────────────────────────────────────────

  if (candidateOnly.length > 0) {
    console.log(`\n${DIM}new in candidate (not in baseline)${RESET}`);
    for (const b of candidateOnly) {
      const label = labelFor(b.key);
      console.log(`  ${DIM}✦ ${label}${RESET}`);
    }
  }

  if (baselineOnly.length > 0) {
    console.log(`\n${DIM}removed from candidate (only in baseline)${RESET}`);
    for (const b of baselineOnly) {
      const label = labelFor(b.key);
      console.log(`  ${DIM}✦ ${label}${RESET}`);
    }
  }

  // ── Summary ──────────────────────────────────────────────────────────────

  const timed = [...eligible, ...frames];
  const faster = timed.filter((b) => b.verdict === 'faster').length;
  const slower = timed.filter((b) => b.verdict === 'slower').length;
  const inconclusive = timed.filter((b) => b.verdict === 'inconclusive').length;
  const neutral = timed.length - faster - slower - inconclusive;

  const parts: string[] = [];
  if (changed.length > 0) parts.push(`${RED}${changed.length} changed${RESET}`);
  if (failed.length > 0) parts.push(`${RED}${failed.length} failed${RESET}`);
  if (faster > 0) parts.push(`${GREEN}${faster} faster${RESET}`);
  if (slower > 0) parts.push(`${RED}${slower} slower${RESET}`);
  if (neutral > 0) parts.push(`${DIM}${neutral} neutral${RESET}`);
  if (inconclusive > 0) parts.push(`${YELLOW}${inconclusive} inconclusive${RESET}`);
  if (skipped.length > 0) parts.push(`${YELLOW}${skipped.length} skipped${RESET}`);
  if (candidateOnly.length) parts.push(`${candidateOnly.length} new`);
  if (baselineOnly.length) parts.push(`${baselineOnly.length} removed`);

  console.log(`\n${BOLD}summary${RESET}  ${parts.join('  ')}`);
  console.log(
    `${DIM}compared: ${timed.length}  matched: ${result.matched}  ✦ ${result.outcome}${RESET}`
  );
  console.log('');
}
