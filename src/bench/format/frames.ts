import type { FrameProfile } from '../frames.ts';
import { summarizeFrames } from '../../frame-summary.ts';
import type { FrameComparison } from '../../frame-compare.ts';
import { formatDelta, formatP } from '../../utils/format.ts';
import { formatNs } from '../../utils/units.ts';

export function frameChange(bench: FrameComparison) {
  if (bench.baseline.metric !== 'stutter' && bench.change !== null) return formatDelta(bench.change);
  return (bench.differenceMs > 0 ? '+' : '') + bench.differenceMs.toFixed(2) + ' ms';
}

// Each column keeps the slowest frame at that position across all replays.
export function framePeaks(
  profile: FrameProfile,
  metric: 'intervalMs' | 'workMs' | 'gpuMs',
  width: number
) {
  const bins = new Float64Array(Math.min(profile.frames, Math.max(1, width)));
  for (const trace of profile.traces) {
    trace[metric]?.forEach((v, i) => {
      const column = Math.floor((i * bins.length) / profile.frames);
      bins[column] = Math.max(bins[column], v);
    });
  }
  return Array.from(bins);
}

export function frameSparklines(
  profiles: FrameProfile[],
  metric: 'intervalMs' | 'workMs' | 'gpuMs',
  width: number
) {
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
  const metrics: ('intervalMs' | 'workMs' | 'gpuMs')[] = ['intervalMs', 'workMs'];
  if (profiles.every((p) => p.traces.every((t) => t.gpuMs))) metrics.push('gpuMs');
  for (const metric of metrics) {
    const label = { intervalMs: 'gap', workMs: 'work', gpuMs: 'GPU' }[metric];
    const rows = frameSparklines(profiles, metric, width - 21);
    for (const [i, { bars, max }] of rows.entries()) {
      const side = profiles.length === 1 ? '' : i ? 'B ' : 'A ';
      lines.push((side + label).padEnd(7) + bars + '  ' + max.toFixed(2) + ' ms');
    }
  }
  return lines;
}

type Summary = ReturnType<typeof summarizeFrames>;
export function frameRate(s: Summary, unit = true) {
  const uncapped = 'stepsPerSecond' in s;
  const rate = uncapped ? s.stepsPerSecond?.toFixed(1) : s.fps?.toFixed(2);
  return (rate ?? '—') + (unit ? (uncapped ? ' steps/s' : ' fps') : '');
}

export function frameTime(ms: number) {
  return ms === 0 ? '0.00 ms' : formatNs(ms * 1e6);
}

export function longFrames({ longGaps, longGapShare }: Summary) {
  if (longGaps === null || longGapShare === null) return;
  const percent = longGapShare * 100;
  const share = percent > 0 && percent < 0.01 ? '<0.01%' : Number(percent.toFixed(2)) + '%';
  return `${longGaps} (${share})`;
}

function summary(s: Summary) {
  const parts = [frameRate(s), 'avg work ' + s.workMs.avg.toFixed(2) + ' ms'];
  if (s.gpuMs) parts.push('avg GPU ' + s.gpuMs.avg.toFixed(2) + ' ms');
  if (s.drawCalls)
    parts.push(Number(s.drawCalls.avg.toFixed(1)) + (s.drawCalls.avg === 1 ? ' draw' : ' draws'));
  return parts.join(' ✦ ');
}

function intervals(s: Summary) {
  const i = s.intervalMs;
  const { longGaps } = s;
  if (longGaps === null) return 'Frame intervals unavailable';
  return (
    'p50 ' +
    i.p50.toFixed(2) +
    '  p95 ' +
    i.p95.toFixed(2) +
    '  p99 ' +
    i.p99.toFixed(2) +
    ' ms' +
    ' ✦ ' +
    longGaps +
    (longGaps === 1 ? ' long gap' : ' long gaps')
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
    ['avg work', (s) => s.workMs.avg.toFixed(2)],
  ];
  if (a.gpuMs || b.gpuMs) metrics.push(['avg GPU', (s) => s.gpuMs?.avg.toFixed(2) ?? '—']);
  if (a.drawCalls || b.drawCalls)
    metrics.push(['draws', (s) => (s.drawCalls ? String(Number(s.drawCalls.avg.toFixed(1))) : '—')]);
  metrics.push(['long gaps', (s) => String(s.longGaps ?? '—')]);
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
  return [
    summary(s),
    intervals(s),
    'Peak by frame ✦ ' +
      p.frames +
      ' frames × ' +
      p.traces.length +
      (p.traces.length === 1 ? ' run' : ' runs') +
      (worst ? ' ✦ worst #' + worst.frame + ' in run ' + worst.block : ''),
    ...graphs([p], width),
  ];
}

export function frameComparisonReport(bench: FrameComparison, width: number) {
  const { baseline: a, candidate: b, paired } = bench;
  const before = summarizeFrames(a);
  const after = summarizeFrames(b);
  const label = {
    gpu: 'GPU mean of medians',
    work: 'work mean of medians',
    interval: 'avg gap',
    stutter: 'excess per run',
  }[a.metric];
  return [
    label +
      ' ' +
      bench.baselineMs.toFixed(2) +
      ' → ' +
      bench.candidateMs.toFixed(2) +
      ' ms ✦ change ' +
      frameChange(bench) +
      ' ✦ ' +
      bench.verdict,
    (paired
      ? a.traces.length + (a.traces.length === 1 ? ' randomized pair' : ' randomized pairs')
      : a.traces.length + ' + ' + b.traces.length + ' independent runs') +
      ' ✦ ' +
      (bench.exact ? 'exact' : 'sampled') +
      ' p ' +
      formatP(bench.p) +
      (bench.equivalenceP === undefined ? '' : ' ✦ equivalence p ' + formatP(bench.equivalenceP)),
    ...table(before, after, width),
    '─'.repeat(width),
    'A baseline ✦ B candidate ✦ peaks over ' + a.frames + ' frames',
    ...graphs([a, b], width),
  ];
}
