import { snapshotsDiffer } from './bench/lib/snapshot.ts';
import {
  formatGcCost,
  formatGcEvents,
  formatGcSpike,
  gcLabel,
  observedGcCost,
} from './bench/format/gc.ts';
import { type GcStats, type Snapshot, isAssertionError } from './bench/types.ts';
import type { LabsConfig } from './config.ts';
import { renderDistributions } from './histogram.ts';
import {
  type ClassifyOptions,
  type Verdict,
  classify,
  comparisonResolution,
  median,
  minMannWhitneyP,
} from './stats.ts';
import {
  type FreqSample,
  type GitInfo,
  type SavedResult,
  arePaired,
  isEnvironmentStable,
  pairedFreqDrift,
} from './store.ts';
import { gitHint } from './cli/utils.ts';
import { BOLD, CYAN, DARK_GRAY, DIM, GRAY, GREEN, RED, RESET, WHITE, YELLOW } from './utils/ansi.ts';
import { formatDelta, formatP, formatTime, visibleLength } from './utils/format.ts';
import { formatBytes } from './utils/units.ts';

// ─── Check infrastructure ────────────────────────────────────────────────────

type CheckResult = { ok: true } | { ok: false; reason: string };

type EnvironmentCheck = (baseline: SavedResult, candidate: SavedResult) => CheckResult;

interface BenchData {
  samples: number[];
  /** Fresh-run medians, the independent experimental units. */
  runMedians?: number[];
}

type BenchCheck = (baseline: BenchData, candidate: BenchData, config: LabsConfig) => CheckResult;

// ─── Environment checks ──────────────────────────────────────────────────────

/** Max relative difference between the two runs' median clock speeds to consider them comparable. */
const CLOCK_COMPARE_THRESHOLD = 0.05;

// Run-level clock signals use only the two long calibrated readings
// (runFreq/postFreq). The cheap 50ms per-block probes estimate the clock with
// a different warmup and budget, so they are only ever compared against each
// other (block-level: clock attribution and the clock-confounded gate) —
// pooling them here would read the calibration offset as drift.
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
  if (hw1.runtime !== hw2.runtime) mismatches.push(`runtime: ${hw1.runtime} vs ${hw2.runtime}`);
  if (mismatches.length > 0) return { ok: false, reason: mismatches.join(', ') };
  return { ok: true };
};

function freqDrift(freqs: FreqSample[]): number {
  if (freqs.length === 0) return 0;
  const all = freqs.flatMap((s) => [s.runFreq, s.postFreq]);
  const min = Math.min(...all);
  const max = Math.max(...all);
  return (max - min) / ((max + min) / 2);
}

// ─── Environment warnings (non-blocking) ─────────────────────────────────────

type EnvironmentWarning = (baseline: SavedResult, candidate: SavedResult) => string[];

export const warnClockDrift: EnvironmentWarning = (baseline, candidate) => {
  const warnings: string[] = [];
  const bFreqs = baseline.environment?.freqs ?? [];
  const cFreqs = candidate.environment?.freqs ?? [];

  // The two sides of an interleaved run drift together, so only the drift
  // between their paired blocks counts. Other runs are judged on their own.
  if (arePaired(baseline, candidate)) {
    const drift = pairedFreqDrift(bFreqs, cFreqs);
    if (drift > CLOCK_COMPARE_THRESHOLD)
      warnings.push(`CPU clock drifted ${(drift * 100).toFixed(1)}% between paired blocks`);
  } else {
    if (!isEnvironmentStable(baseline)) {
      const drift = freqDrift(bFreqs);
      warnings.push(`baseline CPU clock drifted ${(drift * 100).toFixed(1)}% during its run`);
    }
    if (!isEnvironmentStable(candidate)) {
      const drift = freqDrift(cFreqs);
      warnings.push(`candidate CPU clock drifted ${(drift * 100).toFixed(1)}% during its run`);
    }
  }

  let bFreq = 0;
  let cFreq = 0;
  if (bFreqs.length > 0 && cFreqs.length > 0) {
    bFreq = medianFreq(bFreqs);
    cFreq = medianFreq(cFreqs);
  } else {
    bFreq = baseline.hardware.freq;
    cFreq = candidate.hardware.freq;
  }

  if (bFreq > 0 && cFreq > 0) {
    const diff = Math.abs(bFreq - cFreq) / ((bFreq + cFreq) / 2);
    if (diff > CLOCK_COMPARE_THRESHOLD) {
      warnings.push(
        `CPU clock speeds differ between runs (${bFreq.toFixed(2)} GHz vs ${cFreq.toFixed(2)} GHz — ${(diff * 100).toFixed(1)}% apart)`
      );
    }
  }

  return warnings;
};

export const warnFreshRunCountMismatch: EnvironmentWarning = (baseline, candidate) => {
  const b = baseline.blocks ?? 1;
  const c = candidate.blocks ?? 1;
  if (b === c) return [];
  return [
    `runs used different block counts (baseline: ${b}, candidate: ${c}) — ` +
      `eligibility uses the actual counts and configured significance level`,
  ];
};

export const ENVIRONMENT_WARNINGS: EnvironmentWarning[] = [warnClockDrift, warnFreshRunCountMismatch];

/** All environment checks in order. Any failure blocks the entire comparison. */
export const ENVIRONMENT_CHECKS: EnvironmentCheck[] = [checkHardwareMatch];

// ─── Per-bench checks ────────────────────────────────────────────────────────

/**
 * Samples within one process are correlated, so fresh-process blocks are the
 * independent experimental units and verdicts require block replication on
 * both sides. Eligibility also requires enough combined allocations for the
 * exact test to reach the configured alpha.
 *
 * There is deliberately no run-consistency gate: the exact test on block
 * medians is already spread-aware (high spread widens the CI and lifts p), so
 * benchmarks with limited resolution keep their verdicts and are annotated
 * instead of being hidden. Results saved before blocked sampling carry no
 * block medians and are skipped.
 */
const MIN_FRESH_RUNS = 2;

export const checkFreshRunReplication: BenchCheck = (baseline, candidate, config) => {
  const bN = baseline.runMedians?.length ?? 1;
  const cN = candidate.runMedians?.length ?? 1;
  if (bN < MIN_FRESH_RUNS || cN < MIN_FRESH_RUNS) {
    return {
      ok: false,
      reason:
        `insufficient block replication (baseline: ${bN}, candidate: ${cN}; ` +
        `need ≥${MIN_FRESH_RUNS} per side) — re-save with the current version`,
    };
  }

  const alpha = config.alpha ?? 0.05;
  const minP = minMannWhitneyP(bN, cN);
  if (minP <= alpha) return { ok: true };
  return {
    ok: false,
    reason:
      `block counts cannot reach α=${alpha} ` +
      `(baseline: ${bN}, candidate: ${cN}; smallest attainable p=${minP.toPrecision(2)}) — ` +
      `add blocks`,
  };
};

/** All per-bench checks in order. Any failure skips that bench with a reason. */
export const BENCH_CHECKS: BenchCheck[] = [checkFreshRunReplication];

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

export interface EligibleBench {
  kind: 'eligible';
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
  deltaP99: number;
  p: number;
  d: number;
  verdict: Verdict;
  /** Hodges-Lehmann relative delta on block medians; positive means slower. */
  hl: number;
  ciLow: number;
  ciHigh: number;
  /**
   * Worse of the two sides' between-run resolutions (minimum detectable
   * effect from fresh-run median spread). Above minDelta the row is annotated
   * with limited resolution: verdicts still stand, but a neutral means "could
   * not tell", not "no change".
   */
  comparisonResolution: number;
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

/** A candidate error without benchmark stats. */
export interface FailedBench {
  kind: 'failed';
  key: BenchKey;
  /** Whether the error is a failed assertion. */
  check: boolean;
  message: string;
}

export type BenchResult = EligibleBench | SkippedBench | MissingBench | ChangedBench | FailedBench;

export interface CompareResult {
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
  runs?: Array<{ name?: string; stats?: { samples?: number[]; p99?: number }; error?: unknown }>;
};

type ComparableTrial = SavedResult['files'][number]['benchmarks'][number] | LegacyTrial;

function trialRuns(trial: ComparableTrial): Array<{
  name: string;
  samples: number[];
  p99: number;
  batch?: boolean;
  runMedians?: number[];
  calibrationRates?: number[];
  gcValue?: number;
  gcObserved?: boolean;
  gcStats?: GcStats;
  heapP50?: number;
  heapSource?: 'replay';
  snapshot?: Snapshot;
  error?: unknown;
}> {
  const alias = (trial as any).alias ?? 'anonymous';
  const runs = (trial as any).runs as Array<any> | undefined;
  const fromStats = (name: string, stats: any, error: unknown) => ({
    name,
    samples: Array.isArray(stats?.samples) ? stats.samples : [],
    p99: typeof stats?.p99 === 'number' ? stats.p99 : 0,
    batch: stats?.plan?.batch,
    ...(Array.isArray(stats?.blocks?.medians) ? { runMedians: stats.blocks.medians } : {}),
    ...(Array.isArray(stats?.blocks?.freqs) ? { calibrationRates: stats.blocks.freqs } : {}),
    ...(stats?.kind === 'gpu' ? { gpu: true } : {}),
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
    return runs.map((run) => fromStats(run?.name ?? alias, run?.stats, run?.error));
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
  p99: number;
  samples: number[];
  gpu?: boolean;
  batch?: boolean;
  runMedians?: number[];
  calibrationRates?: number[];
  gcValue?: number;
  gcObserved?: boolean;
  gcStats?: GcStats;
  heapP50?: number;
  heapSource?: 'replay';
  snapshot?: Snapshot;
  error?: unknown;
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

function buildIndex(result: SavedResult): Map<string, IndexEntry> {
  const map = new Map<string, IndexEntry>();
  for (const f of result.files) {
    for (const trial of f.benchmarks) {
      for (const run of trialRuns(trial)) {
        const key = `${f.file}\0${trial.groupName ?? ''}\0${run.name}`;
        map.set(key, {
          p99: run.p99,
          samples: run.samples,
          batch: run.batch,
          ...(run.runMedians ? { runMedians: run.runMedians } : {}),
          ...(run.calibrationRates ? { calibrationRates: run.calibrationRates } : {}),
          ...(run.gcValue !== undefined ? { gcValue: run.gcValue } : {}),
          ...(run.gcObserved !== undefined ? { gcObserved: run.gcObserved } : {}),
          ...(run.gcStats ? { gcStats: run.gcStats } : {}),
          ...(run.heapP50 !== undefined ? { heapP50: run.heapP50 } : {}),
          ...(run.heapSource ? { heapSource: run.heapSource } : {}),
          ...(run.snapshot !== undefined ? { snapshot: run.snapshot } : {}),
          ...(run.error !== undefined ? { error: run.error } : {}),
        });
      }
    }
  }
  return map;
}

function trialKey(
  file: string,
  trial: SavedResult['files'][number]['benchmarks'][number],
  runName: string
): string {
  return `${file}\0${trial.groupName ?? ''}\0${runName}`;
}

function benchKey(
  file: string,
  trial: SavedResult['files'][number]['benchmarks'][number],
  runName: string
): BenchKey {
  return { file, group: trial.groupName ?? trial.alias, name: runName };
}

// ─── Clock gate ──────────────────────────────────────────────────────────────

/**
 * Median calibration rates must differ by more than this before normalization
 * can veto a verdict. The short probes carry a percent or two of variation;
 * below this threshold a disagreement says more about the probe than machine
 * state, and skipping would eat real verdicts.
 */
const CALIBRATION_GATE_MIN_DIFF = 0.02;
const CLOCK_CONFOUNDED_PREFIX = 'clock-confounded — ';

/**
 * Re-judges a benchmark after calibration-rate normalization and returns a
 * skip reason when the verdicts disagree. Only applies when both sides carry
 * a valid probe for every run and their median rates differ beyond the jitter
 * guard. With similar rates, normalization would mostly add probe variation.
 */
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
    calibrationRates.every((rate) => rate > 0);
  if (!usable(base.runMedians, baselineRates) || !usable(candidate.runMedians, candidateRates))
    return undefined;

  const baselineRate = median(baselineRates!);
  const candidateRate = median(candidateRates!);
  const rateDiff = Math.abs(baselineRate - candidateRate) / ((baselineRate + candidateRate) / 2);
  if (rateDiff <= CALIBRATION_GATE_MIN_DIFF) return undefined;

  const normalizedTimes = (runMedians: number[], calibrationRates: number[]) =>
    runMedians.map((runMedian, i) => runMedian * calibrationRates[i]);
  const normalizedVerdict = classify(
    normalizedTimes(base.runMedians!, baselineRates!),
    normalizedTimes(candidate.runMedians!, candidateRates!),
    opts
  ).verdict;
  if (normalizedVerdict === timeVerdict) return undefined;

  return (
    `${CLOCK_CONFOUNDED_PREFIX}${base.gpu ? 'GPU ' : ''}${timeVerdict}→${normalizedVerdict} · ` +
    `${baselineRate.toFixed(2)}→${candidateRate.toFixed(2)}`
  );
}

// ─── Core comparison ─────────────────────────────────────────────────────────

export function compare(
  baseline: SavedResult,
  candidate: SavedResult,
  config: LabsConfig
): CompareResult {
  const opts: ClassifyOptions = {
    alpha: config.alpha,
    minDelta: config.minDelta,
  };

  const environmentFailures: string[] = [];
  for (const check of ENVIRONMENT_CHECKS) {
    const result = check(baseline, candidate);
    if (!result.ok) environmentFailures.push(result.reason);
  }

  const environmentWarnings: string[] = [];
  for (const warn of ENVIRONMENT_WARNINGS) {
    environmentWarnings.push(...warn(baseline, candidate));
  }

  const benches: BenchResult[] = [];

  if (environmentFailures.length > 0) {
    return {
      baselineName: baseline.name,
      candidateName: candidate.name,
      ...(baseline.git ? { baselineGit: baseline.git } : {}),
      ...(candidate.git ? { candidateGit: candidate.git } : {}),
      hardware: baseline.hardware,
      environmentFailures,
      environmentWarnings,
      benches,
    };
  }

  const baseIndex = buildIndex(baseline);
  const candidateIndex = buildIndex(candidate);

  for (const [key] of baseIndex) {
    if (!candidateIndex.has(key)) {
      const parts = key.split('\0');
      benches.push({
        kind: 'missing',
        key: { file: parts[0], group: parts[1] || parts[2], name: parts[2] },
        presentIn: 'baseline',
      });
    }
  }

  for (const f of candidate.files) {
    for (const trial of f.benchmarks) {
      for (const run of trialRuns(trial)) {
        const key = trialKey(f.file, trial, run.name);
        const key_ = benchKey(f.file, trial, run.name);
        const base = baseIndex.get(key);

        if (base === undefined) {
          benches.push({ kind: 'missing', key: key_, presentIn: 'candidate' });
          continue;
        }

        if (run.error !== undefined) {
          benches.push({
            kind: 'failed',
            key: key_,
            check: isAssertionError(run.error),
            message: errorMessage(run.error),
          });
          continue;
        }

        if (base.error !== undefined) {
          const how = isAssertionError(base.error) ? 'failed its check' : 'errored';
          benches.push({
            kind: 'skipped',
            key: key_,
            reason: `baseline run ${how}: ${errorMessage(base.error)}`,
          });
          continue;
        }

        // Output changes take precedence over speed verdicts.
        if (
          base.snapshot !== undefined &&
          run.snapshot !== undefined &&
          snapshotsDiffer(base.snapshot, run.snapshot, config.snapshotTolerance)
        ) {
          benches.push({
            kind: 'changed',
            key: key_,
            baselineP50: typicalTime(base),
            candidateP50: typicalTime(run),
          });
          continue;
        }

        if (
          !!(base.gcStats && base.gcStats.source !== 'replay') !==
          !!(run.gcStats && run.gcStats.source !== 'replay')
        ) {
          benches.push({
            kind: 'skipped',
            key: key_,
            reason: 'GC observation during sampling differs between runs',
          });
          continue;
        }

        if (base.batch !== undefined && run.batch !== undefined && base.batch !== run.batch) {
          environmentWarnings.push(
            `${[key_.file, trial.groupName, run.name].filter(Boolean).join(' / ')} changed from ${base.batch ? 'batched to unbatched' : 'unbatched to batched'} sampling. Pin the same mode with .batch() for a like-for-like comparison.`
          );
        }

        const benchData = {
          baseline: { samples: base.samples, runMedians: base.runMedians },
          candidate: { samples: run.samples, runMedians: run.runMedians },
        };

        let skipReason: string | undefined;
        for (const check of BENCH_CHECKS) {
          const result = check(benchData.baseline, benchData.candidate, config);
          if (!result.ok) {
            skipReason = result.reason;
            break;
          }
        }

        if (skipReason !== undefined) {
          benches.push({ kind: 'skipped', key: key_, reason: skipReason });
          continue;
        }

        const baselineMedian = median(base.runMedians!);
        const candidateMedian = median(run.runMedians!);
        const deltaP50 = baselineMedian > 0 ? (candidateMedian - baselineMedian) / baselineMedian : 0;
        const deltaP99 = base.p99 > 0 ? (run.p99 - base.p99) / base.p99 : 0;
        // Verdicts test fresh-run medians: samples within a process are correlated,
        // so pooled samples would shrink p arbitrarily without independent
        // replication. Pooled data remains for the display columns only.
        const time = classify(base.runMedians!, run.runMedians!, opts);

        // A common-mode machine-speed difference shifts every run together,
        // which the rank test cannot see. Require the verdict to survive
        // normalization by each run's software calibration rate.
        const calibrationGate = calibrationSensitive(base, run, time.verdict, opts);
        if (calibrationGate !== undefined) {
          benches.push({ kind: 'skipped', key: key_, reason: calibrationGate });
          continue;
        }

        const gc =
          base.gcObserved === run.gcObserved &&
          base.gcStats?.source === run.gcStats?.source &&
          base.gcStats?.durationKind === run.gcStats?.durationKind
            ? metricChange(base.gcValue, run.gcValue)
            : undefined;
        const heap =
          base.heapSource === run.heapSource ? metricChange(base.heapP50, run.heapP50) : undefined;
        benches.push({
          kind: 'eligible',
          key: key_,
          baselineP50: baselineMedian,
          candidateP50: candidateMedian,
          baselineP99: base.p99,
          candidateP99: run.p99,
          baselineRunMedians: base.runMedians!,
          candidateRunMedians: run.runMedians!,
          baselineSamples: base.samples,
          candidateSamples: run.samples,
          deltaP50,
          deltaP99,
          p: time.p,
          d: time.d,
          verdict: time.verdict,
          hl: time.hl,
          ciLow: time.ciLow,
          ciHigh: time.ciHigh,
          comparisonResolution: Math.max(
            comparisonResolution(base.runMedians!),
            comparisonResolution(run.runMedians!)
          ),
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
          ...(heap
            ? { heap: { ...heap, ...(run.heapSource ? { source: run.heapSource } : {}) } }
            : {}),
        });
      }
    }
  }

  return {
    baselineName: baseline.name,
    candidateName: candidate.name,
    ...(baseline.git ? { baselineGit: baseline.git } : {}),
    ...(candidate.git ? { candidateGit: candidate.git } : {}),
    hardware: baseline.hardware,
    environmentFailures,
    environmentWarnings,
    benches,
  };
}

/** Whether correctness checks should fail the CLI command. */
export function compareFailed(result: CompareResult): boolean {
  return result.benches.some((b) => b.kind === 'changed' || b.kind === 'failed');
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
  return { color: GRAY, symbol: '■' };
}

// ─── Report ──────────────────────────────────────────────────────────────────

export function printCompareReport(result: CompareResult, config: LabsConfig): void {
  const side = (name: string, git?: GitInfo) => (git ? `${name} (${gitHint(git)})` : name);
  console.log(
    `\n${BOLD}${CYAN}━━ compare${RESET} ${DIM}${side(result.baselineName, result.baselineGit)} -> ${side(result.candidateName, result.candidateGit)}${RESET}`
  );
  console.log(`${DIM}${result.hardware.cpu ?? 'unknown CPU'}${RESET}`);
  console.log(
    `${DIM}Mann-Whitney U on block medians  α=${config.alpha}  minΔ=${(config.minDelta * 100).toFixed(0)}%${RESET}\n`
  );

  if (result.environmentWarnings.length > 0) {
    for (const reason of result.environmentWarnings) {
      console.log(`${YELLOW}⚠ ${reason}${RESET}`);
    }
    console.log('');
  }

  if (result.environmentFailures.length > 0) {
    console.log(`${RED}✖ cannot compare — environment check failed${RESET}`);
    for (const reason of result.environmentFailures) {
      console.log(`  ${DIM}· ${reason}${RESET}`);
    }
    console.log('');
    return;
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

  if (
    rows.length === 0 &&
    failed.length === 0 &&
    skipped.length === 0 &&
    candidateOnly.length === 0
  ) {
    console.log(`${DIM}No benchmarks to compare${RESET}`);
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
      ` ${'Δp50'.padStart(DELTA_COL)}` +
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
          console.log(`  • ${lastGroup}`);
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
      const neutral = bench.verdict === 'neutral';
      const dp50Color = neutral ? DIM : bench.verdict === 'faster' ? GREEN : RED;
      const dp99Color = neutral ? DIM : deltaColor(bench.deltaP99, sig);
      const pColor = neutral ? DIM : WHITE;
      const hasLimitedResolution = bench.comparisonResolution > config.minDelta;
      if (hasLimitedResolution) sawLimitedResolution = true;
      const resolutionLabel = `⚠ ~±${(bench.comparisonResolution * 100).toFixed(0)}%`;

      console.log(
        `  ${color}${symbol}${RESET} ${WHITE}${name}${RESET}` +
          ` ${GRAY}${formatTime(bench.baselineP50).padStart(TIME_COL)}${RESET}` +
          ` ${GRAY}${formatTime(bench.candidateP50).padStart(TIME_COL)}${RESET}` +
          ` ${dp50Color}${formatDelta(bench.deltaP50).padStart(DELTA_COL)}${RESET}` +
          ` ${dp99Color}${formatDelta(bench.deltaP99).padStart(DELTA_COL)}${RESET}` +
          ` ${pColor}${formatP(bench.p).padStart(P_COL)}${RESET}` +
          ` ${neutral ? DIM : WHITE}${formatCI(bench.ciLow, bench.ciHigh).padStart(CI_COL)}${RESET}`
      );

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
          if (!stats) continue;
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
        `${YELLOW}⚠ Limited resolution:${RESET} ${DIM}Neutral results are inconclusive at the shown resolution.${RESET}`
      );
      console.log('');
    }
  }

  // Failed benches

  if (failed.length > 0) {
    console.log(`\n${RED}failed (${failed.length})${RESET}`);
    for (const b of failed) {
      const label = truncate(b.key.name || b.key.group || 'anonymous');
      const how = b.check ? 'check failed' : 'error';
      console.log(`  ${RED}✗${RESET} ${label}  ${RED}${how}:${RESET} ${DIM}${b.message}${RESET}`);
    }
  }

  // ── Skipped benches ──────────────────────────────────────────────────────

  if (skipped.length > 0) {
    console.log(`\n${YELLOW}skipped (${skipped.length})${RESET}`);
    const calibrationSensitiveSkips = skipped.filter((b) =>
      b.reason.startsWith(CLOCK_CONFOUNDED_PREFIX)
    );
    const otherSkipped = skipped.filter((b) => !b.reason.startsWith(CLOCK_CONFOUNDED_PREFIX));

    if (calibrationSensitiveSkips.length > 0) {
      console.log(`  ${YELLOW}clock-confounded${RESET}`);
      for (const b of calibrationSensitiveSkips) {
        const label = truncate(b.key.name || b.key.group || 'anonymous');
        const detail = b.reason.slice(CLOCK_CONFOUNDED_PREFIX.length);
        console.log(`  ${DIM}· ${label}${RESET}  ${YELLOW}${detail}${RESET}`);
      }
    }

    for (const b of otherSkipped) {
      const label = truncate(b.key.name || b.key.group || 'anonymous');
      console.log(`  ${DIM}· ${label}${RESET}  ${YELLOW}${b.reason}${RESET}`);
    }
  }

  // ── Missing benches ──────────────────────────────────────────────────────

  if (candidateOnly.length > 0) {
    console.log(`\n${DIM}new in candidate (not in baseline)${RESET}`);
    for (const b of candidateOnly) {
      const label =
        b.key.group && b.key.group !== b.key.name
          ? `${b.key.group} > ${b.key.name || 'anonymous'}`
          : b.key.name || 'anonymous';
      console.log(`  ${DIM}· ${label}${RESET}`);
    }
  }

  if (baselineOnly.length > 0) {
    console.log(`\n${DIM}removed from candidate (only in baseline)${RESET}`);
    for (const b of baselineOnly) {
      const label =
        b.key.group && b.key.group !== b.key.name
          ? `${b.key.group} > ${b.key.name || 'anonymous'}`
          : b.key.name || 'anonymous';
      console.log(`  ${DIM}· ${label}${RESET}`);
    }
  }

  // ── Summary ──────────────────────────────────────────────────────────────

  const faster = eligible.filter((b) => b.verdict === 'faster').length;
  const slower = eligible.filter((b) => b.verdict === 'slower').length;
  const neutral = eligible.length - faster - slower;

  const parts: string[] = [];
  if (changed.length > 0) parts.push(`${RED}${changed.length} changed${RESET}`);
  if (failed.length > 0) parts.push(`${RED}${failed.length} failed${RESET}`);
  if (faster > 0) parts.push(`${GREEN}${faster} faster${RESET}`);
  if (slower > 0) parts.push(`${RED}${slower} slower${RESET}`);
  if (neutral > 0) parts.push(`${DIM}${neutral} neutral${RESET}`);
  if (skipped.length > 0) parts.push(`${YELLOW}${skipped.length} skipped${RESET}`);

  console.log(`\n${BOLD}summary${RESET}  ${parts.join('  ')}`);
  console.log(`${DIM}compared: ${eligible.length}  matched: ${result.benches.length}${RESET}`);
  console.log('');
}
