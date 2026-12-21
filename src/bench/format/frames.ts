import type { FrameProfile } from '../frames.ts';
import { summarizeFrames } from '../../frame-summary.ts';
import type { FrameComparison } from '../../frame-compare.ts';
import { formatDelta, formatP } from '../../utils/format.ts';
import { formatNs } from '../../utils/units.ts';

function intervalUnit(profile: FrameProfile) {
  return profile.loop === 'uncapped' ? 'step' : 'frame';
}

export function frameMetricLabel(profile: FrameProfile, compact = false) {
  const unit = intervalUnit(profile);
  return (
    {
      stutter: compact ? 'stutter' : 'stutter per run',
      interval: compact ? unit : `avg ${unit} time`,
      gpu: compact ? 'GPU' : 'GPU mean of medians',
      work: compact ? 'CPU' : 'CPU mean of medians',
    }[profile.metric] ?? (compact ? profile.metric : 'reported ' + profile.metric)
  );
}

export function frameTest(bench: FrameComparison, format = formatP) {
  return bench.equivalenceP === undefined
    ? 'p ' + format(bench.p)
    : 'equivalence p ' + format(bench.equivalenceP);
}

export function frameChange(bench: FrameComparison) {
  if (bench.baseline.metric !== 'stutter' && bench.change !== null) return formatDelta(bench.change);
  return (bench.differenceMs > 0 ? '+' : '') + bench.differenceMs.toFixed(2) + ' ms';
}

// Each column keeps the slowest frame at that position across all replays.
export function framePeaks(profile: FrameProfile, metric: string, width: number) {
  const bins = new Float64Array(Math.min(profile.frames, Math.max(1, width)));
  for (const trace of profile.traces) {
    const values =
      metric === 'intervalMs' || metric === 'workMs' || metric === 'gpuMs'
        ? trace[metric]
        : trace.measurements?.[metric]?.values;
    values?.forEach((v, i) => {
      const column = Math.floor((i * bins.length) / profile.frames);
      bins[column] = Math.max(bins[column], v);
    });
  }
  return Array.from(bins);
}

export function frameSparklines(profiles: FrameProfile[], metric: string, width: number) {
  const traces = profiles.map((p) => framePeaks(p, metric, width));
  const scale = Math.max(
    ...traces.flat(),
    metric === 'intervalMs' && profiles[0].loop !== 'uncapped'
      ? 2000 / profiles[0].hz
      : Number.EPSILON
  );
  return traces.map((values) => ({
    bars: values.map((v) => '▁▂▃▄▅▆▇█'[Math.round((v / scale) * 7)]).join(''),
    max: Math.max(...values),
  }));
}

function graphs(profiles: FrameProfile[], width: number) {
  const lines: string[] = [];
  const metrics: string[] = ['intervalMs', 'workMs'];
  if (profiles.every((p) => p.traces.every((t) => t.gpuMs))) metrics.push('gpuMs');
  const reported = profiles[0].traces[0]?.measurements;
  metrics.push(...Object.keys(reported ?? {}));
  for (const metric of metrics) {
    const label =
      {
        intervalMs: intervalUnit(profiles[0]),
        workMs: 'CPU',
        gpuMs: 'GPU',
      }[metric] ?? metric;
    const size = Math.max(8, label.length + 3);
    const rows = frameSparklines(profiles, metric, width - size - 13);
    for (const [i, { bars, max }] of rows.entries()) {
      const side = profiles.length === 1 ? '' : i ? 'B ' : 'A ';
      const value = reported?.[metric]
        ? max.toFixed(2) + ' ' + reported[metric].unit
        : frameTime(max);
      lines.push((side + label).padEnd(size) + bars + '  ' + value);
    }
  }
  return lines;
}

type Summary = ReturnType<typeof summarizeFrames>;
export function measurementLines(measurements: Summary['measurements']) {
  return Object.entries(measurements ?? {}).map(
    ([name, { unit, p50, p99 }]) =>
      `reported ${name}  p50 ${p50.toFixed(2)}  p99 ${p99.toFixed(2)} ${unit}`
  );
}

export function frameRate(s: Summary, unit = true) {
  const uncapped = 'stepsPerSecond' in s;
  const rate = uncapped ? s.stepsPerSecond?.toFixed(1) : s.fps?.toFixed(2);
  return (rate ?? '—') + (unit ? (uncapped ? ' steps/s' : ' fps') : '');
}

export function frameTime(ms: number) {
  return ms === 0 ? '0.00 ms' : formatNs(ms * 1e6);
}

export function share(fraction: number) {
  const percent = fraction * 100;
  return percent > 0 && percent < 0.01 ? '<0.01%' : Number(percent.toFixed(2)) + '%';
}

export function longFrames({ longGaps, longGapShare }: Summary) {
  if (longGaps === null || longGapShare === null) return;
  return `${longGaps} (${share(longGapShare)})`;
}

function summary(s: Summary) {
  const parts = [frameRate(s), 'avg CPU ' + frameTime(s.workMs.avg)];
  if (s.gpuMs) parts.push('avg GPU ' + frameTime(s.gpuMs.avg));
  if (s.drawCalls)
    parts.push(Number(s.drawCalls.avg.toFixed(1)) + (s.drawCalls.avg === 1 ? ' draw' : ' draws'));
  return parts.join(' ✦ ');
}

function intervals(s: Summary) {
  const i = s.intervalMs;
  const { longGaps } = s;
  const uncapped = 'stepsPerSecond' in s;
  if ((uncapped ? s.stepsPerSecond : s.fps) === null)
    return uncapped ? 'Step intervals unavailable' : 'Frame intervals unavailable';
  return (
    'p50 ' +
    i.p50.toFixed(2) +
    '  p95 ' +
    i.p95.toFixed(2) +
    '  p99 ' +
    i.p99.toFixed(2) +
    ' ms' +
    ' ✦ ' +
    (uncapped
      ? share(s.workOverBudget) + ' CPU steps over budget'
      : longGaps + (longGaps === 1 ? ' long frame' : ' long frames'))
  );
}

function table(a: Summary, b: Summary, width: number) {
  const metrics: Array<[string, (s: Summary) => string]> = [
    [
      'stepsPerSecond' in a ? 'steps/s' : 'fps',
      (s) => ('stepsPerSecond' in s ? s.stepsPerSecond : s.fps)?.toFixed(2) ?? '—',
    ],
    ['p50', (s) => s.intervalMs.p50.toFixed(2)],
    ['p95', (s) => s.intervalMs.p95.toFixed(2)],
    ['p99', (s) => s.intervalMs.p99.toFixed(2)],
    ['avg CPU', (s) => s.workMs.avg.toFixed(2)],
  ];
  if (a.gpuMs || b.gpuMs) metrics.push(['avg GPU', (s) => s.gpuMs?.avg.toFixed(2) ?? '—']);
  if (a.drawCalls || b.drawCalls)
    metrics.push(['draws', (s) => (s.drawCalls ? String(Number(s.drawCalls.avg.toFixed(1))) : '—')]);
  if ('stepsPerSecond' in a) metrics.push(['CPU over budget', (s) => share(s.workOverBudget)]);
  else metrics.push(['long frames', (s) => String(s.longGaps ?? '—')]);
  const columns = metrics.map(([name, value]) => [name, value(a), value(b)]);
  const lines = ['ms', 'A ', 'B '];
  for (const column of columns) {
    const length = Math.max(...column.map((v) => v.length));
    for (let i = 0; i < 3; i++) lines[i] += '  ' + column[i].padStart(length);
  }
  if (lines[0].length > width)
    return ['A  ' + summary(a), 'B  ' + summary(b), 'A  ' + intervals(a), 'B  ' + intervals(b)];
  return lines;
}

export function frameReport(p: FrameProfile, width: number) {
  const s = summarizeFrames(p);
  const { worst } = s;
  const unit = intervalUnit(p);
  return [
    summary(s),
    intervals(s),
    ...measurementLines(s.measurements),
    `Peak by ${unit} ✦ ${p.frames} ${unit}s × ${p.traces.length}` +
      (p.traces.length === 1 ? ' run' : ' runs') +
      (worst ? ' ✦ worst #' + worst.frame + ' in run ' + worst.block : ''),
    ...graphs([p], width),
  ];
}

export function frameComparisonReport(bench: FrameComparison, width: number) {
  const { baseline: a, candidate: b, paired } = bench;
  const before = summarizeFrames(a);
  const after = summarizeFrames(b);
  return [
    frameMetricLabel(a) +
      ' ' +
      frameTime(bench.baselineMs) +
      ' → ' +
      frameTime(bench.candidateMs) +
      ' ✦ change ' +
      frameChange(bench) +
      ' ✦ ' +
      bench.verdict,
    (paired
      ? a.traces.length + (a.traces.length === 1 ? ' randomized pair' : ' randomized pairs')
      : a.traces.length + ' + ' + b.traces.length + ' independent runs') +
      ' ✦ ' +
      (bench.exact ? 'exact ' : 'sampled ') +
      frameTest(bench),
    ...table(before, after, width),
    '─'.repeat(width),
    `A baseline ✦ B candidate ✦ peaks over ${a.frames} ${intervalUnit(a)}s`,
    ...graphs([a, b], width),
  ];
}
