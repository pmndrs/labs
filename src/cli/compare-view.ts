import {
  frameChange,
  frameMetricLabel,
  frameRate,
  frameSparklines,
  frameTest,
  frameTime,
  longFrames,
  share,
} from '../bench/format/frames.ts';
import { gcLabel } from '../bench/format/gc.ts';
import type { GcStats } from '../bench/types.ts';
import type { BenchResult, CompareResult, EligibleBench } from '../compare.ts';
import type { LabsConfig } from '../config.ts';
import type { FrameComparison } from '../frame-compare.ts';
import { summarizeFrames } from '../frame-summary.ts';
import { renderDistributions } from '../histogram.ts';
import {
  BOLD,
  BLACK,
  CYAN,
  DARK_GRAY,
  GRAY,
  GREEN,
  MAGENTA,
  RED,
  WHITE,
  YELLOW,
} from '../utils/ansi.ts';
import { formatDelta } from '../utils/format.ts';
import { formatBytes, formatNs } from '../utils/units.ts';
import type {
  TerminalViewState as CompareViewState,
  TerminalFrame as CompareFrame,
} from './screen.ts';
import { TerminalCanvas, terminalText, textWidth, wrapWarnings, wrapText } from './terminal.ts';
import { runtimeLabel } from './utils.ts';

function style(bench: BenchResult) {
  if (bench.kind === 'eligible' || bench.kind === 'frames') {
    const color = { faster: GREEN, slower: RED, inconclusive: YELLOW, neutral: GRAY };
    return { label: bench.verdict, color: color[bench.verdict] };
  }
  if (bench.kind === 'missing')
    return { label: bench.presentIn === 'candidate' ? 'new' : 'removed', color: GRAY };
  return { label: bench.kind, color: bench.kind === 'skipped' ? YELLOW : RED };
}

function name(bench: BenchResult): string {
  return bench.key.name || bench.key.group || 'anonymous';
}

function pValue(p: number): string {
  return p < 0.001 ? '< 0.001' : p.toFixed(3);
}

function bytes(value: number): string {
  return formatBytes(value, false).replace(/\b([kmgtp]?)b\b/g, (_, unit: string) =>
    unit ? unit.toUpperCase() + 'iB' : 'B'
  );
}

function consistency(
  canvas: TerminalCanvas,
  bench: EligibleBench,
  y: number,
  x: number,
  width: number
): void {
  width = Math.min(width, 48);
  const base = bench.baselineRunMedians;
  const cand = bench.candidateRunMedians;
  const count =
    base.length === cand.length ? `${base.length} runs` : `${base.length}/${cand.length} runs`;
  canvas.put(y, x, `consistency ✦ ${count}`, GRAY, width);
  const values = [...base, ...cand].filter(Number.isFinite);
  if (!values.length) return;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || Math.abs(max) * 0.1 || 1;
  const step = 10 ** Math.floor(Math.log10(span));
  const low = Math.max(0, Math.floor((min - span * 0.06) / step) * step);
  const high = Math.ceil((max + span * 0.06) / step) * step;
  const divisor = high >= 1e9 ? 1e9 : high >= 1e6 ? 1e6 : high >= 1e3 ? 1e3 : 1;
  const unit = divisor === 1e9 ? 's' : divisor === 1e6 ? 'ms' : divisor === 1e3 ? 'µs' : 'ns';
  const digits = Math.max(0, Math.min(10, -Math.round(Math.log10(step / divisor))));
  const label = (value: number) => `${Number((value / divisor).toFixed(digits))} ${unit}`;
  [base, cand].forEach((medians, side) => {
    const bins = Array<number>(Math.max(1, width - 2)).fill(0);
    for (const value of medians) {
      if (!Number.isFinite(value)) continue;
      const column = Math.max(
        0,
        Math.min(bins.length - 1, Math.round(((value - low) / (high - low)) * (bins.length - 1)))
      );
      bins[column]++;
    }
    bins.forEach((runs, column) => {
      if (runs)
        canvas.put(y + 1 + side, x + 1 + column, runs === 1 ? '●' : '⬤', side ? MAGENTA : CYAN);
    });
  });
  canvas.put(y + 3, x, '╞' + '─'.repeat(width - 2) + '╡', DARK_GRAY);
  canvas.put(y + 4, x, label(low), GRAY, Math.floor(width / 2));
  canvas.put(y + 4, x + Math.ceil(width / 2), label(high), GRAY, Math.floor(width / 2), true);
}

function confidenceInterval(
  canvas: TerminalCanvas,
  bench: EligibleBench,
  result: CompareResult,
  config: LabsConfig,
  y: number,
  x: number,
  width: number
): void {
  const heading = `${Number(((1 - config.alpha) * 100).toFixed(1))}% CI`;
  const range = `${formatDelta(bench.ciLow)} to ${formatDelta(bench.ciHigh)}`;
  const p = `p ${pValue(bench.p)}`;
  const rangeX = textWidth(heading) + 2;
  const wrapP = rangeX + textWidth(range) + 2 + textWidth(p) > width;
  canvas.put(y, x, heading, GRAY);
  canvas.put(y, x + rangeX, range, WHITE, width - rangeX);
  canvas.put(y + Number(wrapP), x, p, GRAY, width, true);

  // Keep a shared scale so the interval stays comparable when selecting another benchmark.
  const extents = result.benches
    .flatMap((item) => (item.kind === 'eligible' ? [item.ciLow, item.ciHigh] : []))
    .filter(Number.isFinite);
  const limit = Math.ceil(Math.max(0.05, config.minDelta, ...extents.map(Math.abs)) / 0.05) * 0.05;
  const column = (value: number) => Math.round(((value + limit) / (2 * limit)) * (width - 1));
  const low = column(bench.ciLow);
  const high = column(bench.ciHigh);
  const zero = column(0);
  const { color } = style(bench);
  const ink = bench.verdict === 'neutral' ? WHITE : color;
  canvas.put(y + 1, x + zero, '┊', DARK_GRAY);
  canvas.put(y + 3, x + zero, '┊', DARK_GRAY);
  for (let i = 0; i < width; i++) {
    const tick = i === column(-config.minDelta) || i === column(config.minDelta);
    let char = tick ? '┊' : '─';
    if (i >= low && i <= high) char = i === low ? '╞' : i === high ? '╡' : '━';
    if (i === zero) char = '┼';
    if (i === column(bench.hl)) char = '●';
    canvas.put(y + 2, x + i, char, i >= low && i <= high ? ink : DARK_GRAY);
  }
  const end = `${Math.round(limit * 100)}%`;
  canvas.put(y + 4, x, '-' + end, GRAY, zero - 1);
  canvas.put(y + 4, x + zero, '0', GRAY);
  canvas.put(y + 4, x, '+' + end, GRAY, width, true);
}

function measurements(canvas: TerminalCanvas, bench: EligibleBench, y: number): number {
  const width = canvas.width;
  const { gc, heap } = bench;
  const base = gc?.baselineStats;
  const cand = gc?.candidateStats;
  const cost = (ns: number) => (ns === 0 ? '0 ns' : formatNs(ns));
  const peak = (stats: GcStats) =>
    stats.count ? cost(stats.max) : stats.boundaryUncertain ? '—' : '0 ns';
  const columns = [
    ...(width < 71 ? [['p50', formatNs(bench.baselineP50), formatNs(bench.candidateP50)]] : []),
    ['p99', formatNs(bench.baselineP99), formatNs(bench.candidateP99)],
    [
      gcLabel(cand, gc?.observed ? 'perIteration' : undefined),
      gc ? cost(gc.baseline) : '—',
      gc ? cost(gc.candidate) : '—',
    ],
  ];
  if (
    gc?.observed &&
    base &&
    cand &&
    (base.count || cand.count || base.boundaryUncertain || cand.boundaryUncertain)
  ) {
    columns.push([gcLabel(cand, 'max'), peak(base), peak(cand)]);
  }
  columns.push([
    heap?.source === 'replay' ? 'heap replay' : 'heap/iter',
    heap ? bytes(heap.baseline) : '—',
    heap ? bytes(heap.candidate) : '—',
  ]);

  return measurementRows(canvas, y, 'sample times', columns, (width) => {
    const lines = renderDistributions(bench.baselineSamples, bench.candidateSamples, width);
    return [terminalText(lines.baseline), terminalText(lines.candidate)];
  });
}

function measurementRows(
  canvas: TerminalCanvas,
  y: number,
  graphTitle: string,
  columns: string[][],
  graph: (width: number) => string[]
) {
  const width = canvas.width;
  // Keep both runs aligned. Wrap whole columns when the terminal is narrow.
  const widths = [
    Math.max(12, textWidth(graphTitle)),
    ...columns.map((column) => Math.max(...column.map(textWidth))),
  ];
  const start = 12;
  for (let first = 0; first < widths.length;) {
    let space = width - start - widths[first];
    let end = first + 1;
    while (end < widths.length && space >= widths[end] + 2) {
      space -= widths[end] + 2;
      end++;
    }
    const gaps = end - first - 1;
    const gap = gaps ? Math.min(5, 2 + Math.floor(space / gaps)) : 0;
    let edge = width;
    for (let i = end - 1; i >= Math.max(first, 1); i--) {
      const size = widths[i];
      edge -= size;
      columns[i - 1].forEach((value, row) =>
        canvas.put(y + row, edge, value, row ? '' : GRAY, size, true)
      );
      edge -= gap;
    }
    if (first === 0) {
      const [baseline, candidate] = graph(edge - start);
      if (graphTitle) canvas.put(y, start, graphTitle, GRAY);
      canvas.put(y + 1, start, baseline, CYAN);
      canvas.put(y + 2, start, candidate, MAGENTA);
    }
    canvas.put(y + 1, 0, 'baseline', CYAN);
    canvas.put(y + 2, 0, 'candidate', MAGENTA);
    y += 3;
    first = end;
  }
  return y;
}

function frameMeasurements(canvas: TerminalCanvas, bench: FrameComparison, y: number) {
  const profiles = [bench.baseline, bench.candidate];
  const summaries = profiles.map(summarizeFrames);
  const { metric, loop } = bench.baseline;
  const reported = summaries[0].measurements?.[metric];
  const series = metric === 'gpu' ? 'gpuMs' : metric === 'work' ? 'workMs' : 'intervalMs';
  const tail = metric === 'stutter' ? 'max' : 'p99';
  const columns = [
    [
      tail === 'max' ? 'peak' : 'p99',
      ...summaries.map((s) =>
        reported
          ? s.measurements![metric].p99.toFixed(2) + ' ' + reported.unit
          : frameTime(s[series]![tail])
      ),
    ],
    [loop === 'uncapped' ? 'steps/s' : 'fps', ...summaries.map((s) => frameRate(s, false))],
    loop === 'uncapped'
      ? ['CPU over budget', ...summaries.map((s) => share(s.workOverBudget))]
      : ['long frames', ...summaries.map((s) => longFrames(s) ?? '—')],
  ];
  measurementRows(canvas, y, '', columns, (width) =>
    frameSparklines(profiles, reported ? metric : series, width).map((row) => row.bars)
  );
}

function detailLines(
  result: CompareResult,
  config: LabsConfig,
  selected: number,
  width: number,
  colors: boolean,
  environment: string[]
): string[] {
  const bench = result.benches[selected];
  const canvas = new TerminalCanvas(width);
  if (!bench) {
    canvas.put(0, 0, 'no benchmarks to compare', GRAY);
    return canvas.lines(colors);
  }
  const title =
    bench.key.group && bench.key.group !== name(bench)
      ? `${bench.key.group} › ${name(bench)}`
      : name(bench);
  let y = 0;
  const note = (text: string, color = GRAY) => {
    for (const line of wrapText(text, width)) canvas.put(y++, 0, line, color);
  };
  note(title, BOLD);
  if (bench.kind === 'eligible' && bench.metric) note('reported ' + bench.metric);
  if (bench.kind === 'frames') {
    const metric = frameMetricLabel(bench.baseline);
    const runs = bench.baseline.traces.length;
    const samples = bench.paired
      ? runs + (runs === 1 ? ' pair' : ' pairs')
      : runs + ' + ' + bench.candidate.traces.length + ' independent runs';
    const test = samples + ' ✦ ' + frameTest(bench, pValue);
    if (textWidth(title + test) + 2 <= width) canvas.put(0, 0, test, GRAY, width, true);
    else note(test);
    if (width >= 71 && textWidth(title + metric + test) + 5 <= width) {
      canvas.put(0, textWidth(title), ' ✦ ' + metric, GRAY);
    } else {
      const values =
        width < 71 ? frameTime(bench.baselineMs) + ' → ' + frameTime(bench.candidateMs) : '';
      if (values && textWidth(metric + values) + 2 > width) {
        note(metric);
        note(values);
      } else note(values ? metric + '  ' + values : metric);
    }
  }
  const warnings =
    bench.kind === 'eligible' || bench.kind === 'frames' ? [...(bench.warnings ?? [])] : [];
  if (bench.kind === 'eligible' && bench.comparisonResolution > config.minDelta) {
    warnings.push(
      `min detectable change ±${Number((bench.comparisonResolution * 100).toPrecision(2))}%`
    );
  }
  for (const line of [...environment, ...wrapWarnings(warnings, width)]) {
    canvas.put(y++, 0, line, YELLOW);
  }
  if (bench.kind === 'eligible') {
    y = measurements(canvas, bench, y + 1);
    canvas.put(y++, 0, '─'.repeat(width), DARK_GRAY);
    if (width >= 71) {
      const panelWidth = Math.floor((width - 3) / 2);
      consistency(canvas, bench, y, 0, panelWidth - 3);
      confidenceInterval(canvas, bench, result, config, y, panelWidth + 3, width - panelWidth - 3);
    } else {
      consistency(canvas, bench, y, 0, width);
      confidenceInterval(canvas, bench, result, config, y + 6, 0, width);
    }
  } else if (bench.kind === 'frames') {
    frameMeasurements(canvas, bench, y + 1);
  } else if (bench.kind === 'changed') {
    note('output changed', RED);
    note(`baseline ${formatNs(bench.baselineP50)} → candidate ${formatNs(bench.candidateP50)}`);
  } else if (bench.kind === 'failed') {
    note(`${bench.check ? 'check failed' : 'error'}: ${bench.message}`, RED);
  } else if (bench.kind === 'skipped') {
    note(bench.reason, YELLOW);
  } else {
    note(
      bench.presentIn === 'candidate'
        ? 'new in candidate ✦ no baseline result'
        : 'removed from candidate ✦ baseline only'
    );
  }
  return canvas.lines(colors);
}

export type {
  TerminalViewState as CompareViewState,
  TerminalFrame as CompareFrame,
} from './screen.ts';

function summaryItems(result: CompareResult) {
  const counts = new Map<string, { label: string; color: string; count: number }>();
  for (const bench of result.benches) {
    const { label, color } = style(bench);
    const item = counts.get(label);
    if (item) item.count++;
    else counts.set(label, { label, color, count: 1 });
  }
  return [...counts.values()];
}

export function comparisonSummary(result: CompareResult): string {
  const items = summaryItems(result);
  const [bench] = result.benches;
  const summary =
    result.benches.length === 1 && bench.kind === 'frames'
      ? `${frameMetricLabel(bench.baseline)} ${frameChange(bench)} ✦ ${bench.verdict}`
      : items.map(({ label, count }) => `${count} ${label}`).join('  ') || 'no benchmarks';
  return items.some(({ label }) => label === result.outcome)
    ? summary
    : `${summary} ✦ ${result.outcome}`;
}

/** Render one screen without writing to the terminal or changing comparison results. */
export function renderCompareView(
  result: CompareResult,
  config: LabsConfig,
  state: CompareViewState
): CompareFrame {
  const width = Math.max(1, Math.floor(state.columns) - 1);
  const height = Math.max(1, Math.floor(state.rows));
  const colors = state.colors !== false;
  const canvas = new TerminalCanvas(width);
  const selected = Math.max(0, Math.min(result.benches.length - 1, state.selected));
  if (width < 39 || height < 12) {
    canvas.put(0, 0, 'resize to 40×12 ✦ q exit', GRAY);
    return {
      lines: [...canvas.lines(colors), ...Array<string>(height - 1).fill('')],
      selected,
      listOffset: 0,
      detailOffset: 0,
      maxDetailOffset: 0,
      pageSize: 1,
    };
  }
  const innerWidth = width - 2;
  const warnings = wrapWarnings(result.environmentWarnings, innerWidth);
  // Keep long warnings scrollable on short terminals.
  const pinned = warnings.length <= height - 8;
  const header = 1 + (pinned ? warnings.length : 0) + Number(height >= 20);
  const details = detailLines(result, config, selected, innerWidth, colors, pinned ? [] : warnings);
  const available = height - header - 4;
  const detailHeight =
    result.benches[selected]?.kind === 'frames'
      ? Math.min(details.length + 1, available)
      : Math.min(details.length + 1, available, innerWidth >= 71 ? 16 : 24, height - 8);
  const detailTop = height - detailHeight - 1;
  const pageSize = detailTop - header - 2;
  const maxDetailOffset = Math.max(0, details.length - detailHeight + 1);
  const detailOffset = Math.max(0, Math.min(maxDetailOffset, state.detailOffset ?? 0));
  canvas.fill(0, '\x1b[42m' + BLACK, 1, 9);
  canvas.put(0, 1, ' COMPARE ', '', 9);
  if (pinned) {
    for (const [index, line] of warnings.entries())
      canvas.put(index + 1, 1, line, YELLOW, innerWidth);
  }
  const runtime = runtimeLabel(result.hardware.runtime);
  let contextX = 12;
  if (width >= 48) {
    canvas.put(0, contextX, runtime, GRAY);
    contextX += textWidth(runtime) + 2;
  }
  const summary = summaryItems(result);
  const summaryWidth = summary.reduce(
    (n, item) => n + textWidth(`${item.count} ${item.label}`) + 2,
    -2
  );
  const showSummary = summary.length > 0 && width - contextX - summaryWidth >= 22;
  if (showSummary) {
    let x = width - 1 - summaryWidth;
    for (const item of summary) {
      const text = `${item.count} ${item.label}`;
      canvas.put(0, x, text, item.color);
      x += textWidth(text) + 2;
    }
  }
  const namesWidth = width - contextX - 1 - (showSummary ? summaryWidth + 2 : 0);
  const baselineWidth = Math.min(
    textWidth(result.baselineName),
    Math.max(Math.floor((namesWidth - 3) / 2), namesWidth - 3 - textWidth(result.candidateName))
  );
  canvas.put(0, contextX, result.baselineName, CYAN, baselineWidth);
  canvas.put(0, contextX + baselineWidth, ' → ', GRAY, 3);
  canvas.put(
    0,
    contextX + baselineWidth + 3,
    result.candidateName,
    MAGENTA,
    namesWidth - baselineWidth - 3
  );
  const wide = innerWidth >= 71;
  const gap = innerWidth >= 86 ? 3 : 1;
  const frames = wide && result.benches.some((b) => b.kind === 'frames');
  const listColumns = frames ? [7, 10, 10, 11, 12] : wide ? [12, 13, 11, 12] : [11, 12];
  const titleWidth = innerWidth - listColumns.reduce((sum, size) => sum + size + gap, 0);
  const listRow = (
    row: number,
    title: string,
    values: string[],
    styles: string[],
    active = false
  ) => {
    canvas.put(row, 1, title, active ? BOLD : '', titleWidth);
    let x = 1 + titleWidth + gap;
    values.forEach((value, index) => {
      canvas.put(row, x, value, styles[index] + (active ? BOLD : ''), listColumns[index], true);
      x += listColumns[index] + gap;
    });
  };
  listRow(
    header,
    'benchmark',
    frames
      ? ['metric', 'baseline', 'candidate', 'change', 'verdict']
      : wide
        ? ['baseline p50', 'candidate p50', 'change', 'verdict']
        : ['change', 'verdict'],
    frames ? [GRAY, CYAN, MAGENTA, GRAY, GRAY] : wide ? [CYAN, MAGENTA, GRAY, GRAY] : [GRAY, GRAY]
  );
  const entries: Array<{ text?: string; color?: string; index?: number }> = [];
  let file = '';
  let group = '';
  result.benches.forEach((bench, index) => {
    if (bench.key.file !== file) {
      file = bench.key.file;
      group = '';
      entries.push({ text: `› ${file}`, color: BOLD });
    }
    if (bench.key.group !== group) {
      group = bench.key.group;
      if (group && group !== name(bench)) entries.push({ text: `  ${group}`, color: GRAY });
    }
    entries.push({ index });
  });
  const activeRow = Math.max(
    0,
    entries.findIndex((entry) => entry.index === selected)
  );
  let listOffset = Math.max(0, Math.min(state.listOffset ?? 0, entries.length - pageSize));
  if (activeRow < listOffset) listOffset = activeRow;
  if (activeRow >= listOffset + pageSize) listOffset = activeRow - pageSize + 1;
  entries.slice(listOffset, listOffset + pageSize).forEach((entry, index) => {
    const row = index + header + 1;
    if (entry.index === undefined) {
      canvas.put(row, 1, entry.text ?? '', entry.color, innerWidth);
      return;
    }
    const bench = result.benches[entry.index];
    const { color, label } = style(bench);
    const active = entry.index === selected;
    if (active) canvas.fill(row, '\x1b[48;5;236m' + WHITE);
    const title = `${active ? '›' : ' '}${wide ? '   ' : ' '}${name(bench)}`;
    const delta =
      bench.kind === 'eligible'
        ? formatDelta(bench.hl)
        : bench.kind === 'frames'
          ? frameChange(bench)
          : '—';
    const times =
      bench.kind === 'frames'
        ? [frameTime(bench.baselineMs), frameTime(bench.candidateMs)]
        : bench.kind === 'eligible' || bench.kind === 'changed'
          ? [formatNs(bench.baselineP50), formatNs(bench.candidateP50)]
          : ['—', '—'];
    if (frames) {
      const metric =
        bench.kind === 'frames'
          ? frameMetricLabel(bench.baseline, true)
          : bench.kind === 'eligible' && bench.metric
            ? bench.metric
            : bench.kind === 'eligible' || bench.kind === 'changed'
              ? 'p50'
              : '—';
      times.unshift(metric);
    }
    const ink = active && color === GRAY ? WHITE : color;
    listRow(
      row,
      title,
      wide ? [...times, delta, label] : [delta, label],
      frames ? [GRAY, WHITE, WHITE, ink, ink] : wide ? [WHITE, WHITE, ink, ink] : [ink, ink],
      active
    );
  });
  canvas.put(detailTop - 1, 1, '━'.repeat(innerWidth), DARK_GRAY);
  const position = `${result.benches.length ? selected + 1 : 0}/${result.benches.length}`;
  const navigation =
    result.benches[selected]?.kind === 'frames' ? '↑↓ bench   ←→ metric' : '↑↓ select';
  const keys = maxDetailOffset
    ? `[ ] details ${detailOffset + 1}/${maxDetailOffset + 1}`
    : 'pgup pgdn page';
  let controls = `${navigation}   ${keys}   esc / q exit`;
  if (textWidth(controls) + textWidth(position) + 2 > innerWidth) {
    controls = `${navigation}${maxDetailOffset ? '   [ ] details' : ''}   q exit`;
    if (textWidth(controls) + textWidth(position) + 2 > innerWidth) {
      controls = '↑↓ bench  ←→ metric  [ ]  q exit';
    }
  }
  canvas.put(height - 1, 1, controls, GRAY, innerWidth - textWidth(position) - 2);
  canvas.put(height - 1, 1, position, GRAY, innerWidth, true);
  const lines = canvas.lines(colors);
  for (let i = 0; i < detailHeight - 1; i++) {
    lines[detailTop + i] = ' ' + (details[detailOffset + i] ?? ' '.repeat(innerWidth));
  }
  return { lines, selected, listOffset, detailOffset, maxDetailOffset, pageSize };
}
