import { summarizeMeasurements } from '../bench/measurements.ts';
import { observedGcCost } from '../bench/format/gc.ts';
import { summarizeFrames } from '../frame-summary.ts';
import { steadyState } from '../bench/diagnostics.ts';
import type { GcStats, Inspection } from '../bench/types.ts';
import type { CompareResult } from '../compare.ts';
import type { LabsConfig } from '../config.ts';
import type { SavedResult } from '../store.ts';
import { cpuCalibration } from '../calibration.ts';
import { gpuRateDrift } from '../report.ts';
import { runStatus } from './run-view.ts';

function gcJson(gc: GcStats) {
  const uncertain = !gc.count && !!gc.boundaryUncertain;
  return {
    ...(gc.source ? { source: gc.source } : {}),
    ...(gc.durationKind ? { durationKind: gc.durationKind } : {}),
    ...(gc.clockUncertaintyNs !== undefined ? { clockUncertaintyNs: gc.clockUncertaintyNs } : {}),
    ...(gc.boundaryUncertain ? { boundaryUncertain: gc.boundaryUncertain } : {}),
    perIterationNs: observedGcCost(gc) ?? null,
    share: gc.elapsed > 0 && !uncertain ? gc.total / gc.elapsed : null,
    events: gc.count,
    major: gc.major,
    maxNs: uncertain ? null : gc.max,
    maxKind: gc.maxKind ?? null,
  };
}

/** The judged view of a run, with the same conclusions the report screen shows. */
export function runJson(result: SavedResult, config: LabsConfig, saved: boolean) {
  const gpuRates = result.files.flatMap((file) =>
    file.benchmarks.flatMap((trial) =>
      trial.runs.flatMap((run) => (run.stats?.kind === 'gpu' ? (run.stats.blocks?.freqs ?? []) : []))
    )
  );
  return {
    name: result.name,
    saved,
    environment: {
      ...cpuCalibration(result.environment?.freqs ?? [], result.environment?.paired, result.files),
      ...(gpuRates.length ? { gpuSpeedVaried: gpuRateDrift(gpuRates) } : {}),
    },
    benches: result.files.flatMap((file) =>
      file.benchmarks.flatMap((trial) =>
        trial.runs.map((run) => {
          const status = runStatus(
            trial,
            run,
            (file.context ?? result.context)?.noop,
            config.minDelta
          );
          const stats = run.stats;
          return {
            file: file.file,
            runtime: file.context?.runtime ?? result.hardware.runtime,
            group: trial.groupName ?? '',
            name: run.name || trial.alias || 'anonymous',
            status: run.skipped
              ? 'skipped'
              : status.symbol === '✓'
                ? 'passed'
                : status.symbol === '✗'
                  ? 'failed'
                  : 'warning',
            problem: status.problem ?? null,
            message: status.message,
            advice: status.advice,
            minDetectableChange: status.minDetectableChange ?? null,
            clock: run.skipped
              ? null
              : stats?.frames
                ? 'frames'
                : stats?.kind === 'gpu'
                  ? 'gpu'
                  : 'cpu',
            ...(stats?.frames
              ? { frames: { ...stats.frames, summary: summarizeFrames(stats.frames) } }
              : {}),
            ...(stats?.measurements
              ? {
                  metric: stats.plan?.reported?.metric,
                  measurements: stats.measurements,
                  summary: summarizeMeasurements(stats.measurements),
                }
              : {}),
            timeNs: stats
              ? { avg: stats.avg, p75: stats.p75, p99: stats.p99, min: stats.min, max: stats.max }
              : null,
            heapBytes: stats?.heap ?? null,
            warmup: stats?.warmup ?? null,
            steadyState: stats && !stats.frames ? steadyState(stats) : null,
            timingShift: stats?.timingShift ?? null,
            optimization: stats?.optimization ?? null,
            vramBytes: stats?.vram ?? null,
            gc: stats?.gc && 'total' in stats.gc ? gcJson(stats.gc) : null,
          };
        })
      )
    ),
  };
}

/**
 * The judged view of an inspection. Each bench carries the verdict a run gives
 * it, so it reads the same here as in the run's own JSON and report, and adds
 * what the engine did. `inspections` holds one entry per bench in run order.
 * A bench the engine reported nothing for says so unless the run already has a
 * problem with it. The bytecode is long, so it is null unless asked for.
 */
export function inspectJson(
  result: SavedResult,
  config: LabsConfig,
  inspections: Array<Inspection | undefined>,
  bytecode: boolean
) {
  return {
    benches: runJson(result, config, false).benches.map(
      ({ file, group, name, status, problem, message, advice }, index) => {
        const inspection = inspections[index];
        return {
          file,
          group,
          name,
          ...(inspection || status !== 'passed'
            ? { status, problem, message, advice }
            : {
                status: 'warning' as const,
                problem: 'uninspected' as const,
                message: 'V8 reported nothing for this bench',
                advice:
                  'inspection needs a plain JavaScript function, --allow-natives-syntax in nodeFlags, and no V8 log or trace flags of your own',
              }),
          inspection: inspection
            ? { ...inspection, bytecode: bytecode ? inspection.bytecode : null }
            : null,
        };
      }
    ),
  };
}

/** The same estimates and verdicts used by the terminal and CI. */
export function compareJson(result: CompareResult) {
  return {
    outcome: result.outcome,
    baseline: result.baselineName,
    candidate: result.candidateName,
    failures: result.environmentFailures,
    warnings: result.environmentWarnings,
    benches: result.benches.map((bench) => {
      const key = { file: bench.key.file, group: bench.key.group, name: bench.key.name };
      if (bench.kind === 'frames') {
        const {
          baseline,
          candidate,
          key: _key,
          kind: _kind,
          replayWarnings: _replayWarnings,
          ...comparison
        } = bench;
        return {
          ...key,
          ...comparison,
          metric: baseline.metric,
          baseline: summarizeFrames(baseline),
          candidate: summarizeFrames(candidate),
        };
      }
      if (bench.kind === 'eligible') {
        return {
          ...key,
          ...(bench.metric ? { metric: bench.metric } : {}),
          verdict: bench.verdict,
          ...(bench.warnings ? { warnings: bench.warnings } : {}),
          change: bench.hl,
          ci: [bench.ciLow, bench.ciHigh],
          p: bench.p,
          minDetectableChange: bench.comparisonResolution,
          baselineP50Ns: bench.baselineP50,
          candidateP50Ns: bench.candidateP50,
        };
      }
      if (bench.kind === 'changed') return { ...key, verdict: 'changed', reason: 'output changed' };
      if (bench.kind === 'failed') return { ...key, verdict: 'failed', reason: bench.message };
      if (bench.kind === 'skipped') return { ...key, verdict: 'skipped', reason: bench.reason };
      return { ...key, verdict: 'missing', reason: `only in ${bench.presentIn}` };
    }),
  };
}
