import { milliseconds, mergeMeasurements, summarizeMeasurements } from './bench/measurements.ts';
import { mean, median, summarizeSorted } from './stats.ts';
import type { FrameProfile, FrameTrace } from './bench/frames.ts';

function distribution(samples: number[]) {
  const { avg, p50, p95, p99, max } = summarizeSorted(Float64Array.from(samples).sort(), 'nearest');
  return { avg, p50, p95, p99, max };
}

function excess(trace: FrameTrace, budget: number) {
  let total = 0;
  for (const gap of trace.intervalMs) if (gap >= 1.5 * budget) total += gap - budget;
  return total;
}

function frameValue(profile: FrameProfile, trace: FrameTrace) {
  switch (profile.metric) {
    case 'stutter':
      return excess(trace, 1000 / profile.hz);
    case 'gpu':
      return trace.gpuMs && median(trace.gpuMs);
    case 'work':
      return median(trace.workMs);
    case 'interval':
      return mean(trace.intervalMs);
    default: {
      const column = trace.measurements?.[profile.metric];
      const scale = column && milliseconds(column.unit);
      if (scale && complete(column.values, profile.frames)) return median(column.values) * scale;
    }
  }
}

function complete(values: number[] | undefined, frames: number) {
  return values?.length === frames && values.every((v) => Number.isFinite(v) && v >= 0);
}

/** Quantized individual gaps can be zero. The whole replay must advance the clock. */
function resolvedIntervals({ frames, traces }: FrameProfile) {
  return (
    traces.length > 0 &&
    traces.every(
      ({ intervalMs, elapsedMs }) =>
        complete(intervalMs, frames) &&
        intervalMs.some((v) => v > 0) &&
        (elapsedMs === undefined || (Number.isFinite(elapsedMs) && elapsedMs > 0))
    )
  );
}

/** Apply the same timing contract to new runs and saved comparisons. */
export function frameMetricIssue(loop: FrameProfile['loop'], metric: FrameProfile['metric']) {
  if (loop === 'uncapped' && (metric === 'stutter' || metric === 'gpu'))
    return `.metric('${metric}') requires live frames. Use 'work' or 'interval' for uncapped CPU steps.`;
}

export function frameObservations(profile: FrameProfile) {
  const { frames, traces, metric, loop } = profile;
  const issue = frameMetricIssue(loop, metric);
  if (issue) return issue;
  if (
    loop === 'uncapped' &&
    (profile.renderer !== undefined || profile.renderSizes || traces.some((t) => t.gpuMs))
  )
    return 'Uncapped GPU recordings are unsupported. Rerun with live pacing.';
  const values: number[] = [];
  if (!resolvedIntervals(profile))
    return 'Missing or unresolved frame intervals in one or more replays';
  for (const trace of traces) {
    if (!complete(trace.workMs, frames))
      return 'Missing or invalid work timings in one or more replays';
    if (metric === 'gpu' && !complete(trace.gpuMs, frames))
      return 'GPU timings unavailable for one or more replays';
    const value = frameValue(profile, trace);
    if (value === undefined || !Number.isFinite(value) || (metric !== 'stutter' && value <= 0))
      return 'Missing or unresolved ' + metric + ' timings in one or more replays';
    values.push(value);
  }
  return values;
}

export function summarizeFrames(profile: FrameProfile) {
  const { traces, hz, frames, loop } = profile;
  const gaps = traces.flatMap((t) => t.intervalMs);
  const work = traces.flatMap((t) => t.workMs);
  const gpu = traces.flatMap((t) => t.gpuMs ?? []);
  const intervalMs = distribution(gaps);
  const budget = 1000 / hz;
  const resolved = resolvedIntervals(profile);
  const rate = resolved ? 1000 / intervalMs.avg : null;
  const worst = gaps.indexOf(intervalMs.max);
  const live = loop !== 'uncapped' && resolved;
  const long = live ? gaps.filter((g) => g >= 1.5 * budget).length : null;
  return {
    ...(loop === 'uncapped' ? { stepsPerSecond: rate } : { fps: rate }),
    longGaps: long,
    longGapShare: long === null ? null : long / gaps.length,
    excessMsPerRun: live ? mean(traces.map((t) => excess(t, budget))) : null,
    worst: resolved ? { block: Math.floor(worst / frames) + 1, frame: (worst % frames) + 1 } : null,
    intervalMs,
    ...(traces[0]?.measurements
      ? { measurements: summarizeMeasurements(mergeMeasurements(traces.map((t) => t.measurements!))) }
      : {}),
    workMs: distribution(work),
    workOverBudget: work.filter((v) => v > budget).length / work.length,
    ...(gpu.length === gaps.length ? { gpuMs: distribution(gpu) } : {}),
    ...(traces.every((t) => t.drawCalls)
      ? { drawCalls: distribution(traces.flatMap((t) => t.drawCalls!)) }
      : {}),
    ...(traces.every((t) => t.memoryBytes)
      ? { memoryBytes: distribution(traces.flatMap((t) => t.memoryBytes!)) }
      : {}),
  };
}
