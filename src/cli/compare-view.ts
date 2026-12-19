import { formatGcColumns, gcLabel, type GcColumn } from '../bench/format/gc.ts';
import type { GcStats } from '../bench/types.ts';
import type { BenchResult, CompareResult, EligibleBench } from '../compare.ts';
import type { LabsConfig } from '../config.ts';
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

function style(bench: BenchResult): { symbol: string; color: string; label: string } {
  if (bench.kind === 'eligible') {
    if (bench.verdict === 'faster') return { symbol: '▲', color: GREEN, label: 'faster' };
    if (bench.verdict === 'slower') return { symbol: '▼', color: RED, label: 'slower' };
    if (bench.verdict === 'inconclusive')
      return { symbol: '?', color: YELLOW, label: 'inconclusive' };
    return { symbol: '■', color: GRAY, label: 'neutral' };
  }
  if (bench.kind === 'changed') return { symbol: '✗', color: RED, label: 'output changed' };
  if (bench.kind === 'failed') return { symbol: '✗', color: RED, label: 'failed' };
  if (bench.kind === 'skipped') return { symbol: '✦', color: YELLOW, label: 'skipped' };
  return { symbol: '✦', color: GRAY, label: bench.presentIn === 'candidate' ? 'new' : 'removed' };
}

function name(bench: BenchResult): string {
  return bench.key.name || bench.key.group || 'anonymous';
}

function pValue(p: number): string {
  return p < 0.001 ? '< 0.001' : p.toFixed(3);
}

function change(delta: number | null | undefined): string {
  if (delta == null || !Number.isFinite(delta)) return '—';
  const value = formatDelta(delta);
  if (value === '0.0%') return '—';
  return `${delta < 0 ? '▲' : '▼'} ${value}`;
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
  const label = (value: number) => `${Number((value / divisor).toPrecision(3))} ${unit}`;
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
  canvas.put(y + 2, x, '╞', DARK_GRAY);
  canvas.put(y + 2, x + width - 1, '╡', DARK_GRAY);
  canvas.put(y + 3, x, label(low), GRAY, Math.floor(width / 2));
  canvas.put(y + 3, x + Math.ceil(width / 2), label(high), GRAY, Math.floor(width / 2), true);
}

function spread(
  canvas: TerminalCanvas,
  bench: EligibleBench,
  result: CompareResult,
  config: LabsConfig,
  y: number,
  x: number,
  width: number
): void {
  canvas.put(y, x, `spread ✦ ${Number(((1 - config.alpha) * 100).toFixed(1))}% ci`, GRAY, width);
  if (bench.comparisonResolution > config.minDelta) {
    const percent = (bench.comparisonResolution * 100).toFixed(0);
    canvas.put(y + 1, x, `⚠ resolution ~±${percent}%`, YELLOW, width);
  }
  const extents = result.benches
    .flatMap((item) => (item.kind === 'eligible' ? [item.ciLow, item.ciHigh, item.hl] : []))
    .filter(Number.isFinite);
  const limit = Math.ceil(Math.max(0.05, config.minDelta, ...extents.map(Math.abs)) / 0.05) * 0.05;
  const column = (value: number) =>
    Math.max(0, Math.min(width - 1, Math.round(((value + limit) / (limit * 2)) * (width - 1))));
  const low = column(bench.ciLow);
  const high = column(bench.ciHigh);
  const { color } = style(bench);
  for (let i = 0; i < width; i++) {
    const shaded = i >= column(-config.minDelta) && i <= column(config.minDelta);
    const background = shaded ? '\x1b[48;5;236m' : '';
    let char =
      i === column(0)
        ? '┼'
        : i === column(-config.minDelta) || i === column(config.minDelta)
          ? '┊'
          : '─';
    let foreground = i === column(0) ? WHITE : DARK_GRAY;
    if (i >= low && i <= high) {
      char = i === low ? '╞' : i === high ? '╡' : '━';
      foreground = color;
    }
    if (i === column(bench.hl)) {
      char = '●';
      foreground = color;
    }
    canvas.put(y + 2, x + i, char, background + foreground);
  }
  const lowLabel = formatDelta(bench.ciLow);
  const highLabel = formatDelta(bench.ciHigh);
  const lowX = Math.max(
    0,
    Math.min(low - textWidth(lowLabel), width - textWidth(lowLabel) - textWidth(highLabel) - 1)
  );
  const highX = Math.min(
    width - textWidth(highLabel),
    Math.max(high, lowX + textWidth(lowLabel) + 1)
  );
  canvas.put(y + 3, x + lowX, lowLabel, color, textWidth(lowLabel));
  canvas.put(y + 3, x + highX, highLabel, color, textWidth(highLabel));
}

function measurements(canvas: TerminalCanvas, bench: EligibleBench, y: number): number {
  const width = canvas.width;
  const { gc, heap } = bench;
  const base = gc?.baselineStats;
  const cand = gc?.candidateStats;
  const hasEvents = (stats: GcStats) => stats.count || stats.boundaryUncertain;

  function metric(heading: string, baseline: string, candidate: string, delta: string) {
    return {
      heading,
      delta,
      baseline: { value: baseline, detail: '' },
      candidate: { value: candidate, detail: '' },
    };
  }
  function collection(column: GcColumn, stats: GcStats) {
    if (!hasEvents(stats)) return { value: column.value, detail: '' };
    return {
      value: column.qualifier ? `${column.qualifier} ${column.value}` : column.value,
      detail: column.detail,
    };
  }
  const cost = (ns: number) => (ns === 0 ? '0 ns' : formatNs(ns));
  const columns = [
    metric(
      'median',
      formatNs(bench.baselineP50),
      formatNs(bench.candidateP50),
      formatDelta(bench.deltaP50)
    ),
    metric('p99', formatNs(bench.baselineP99), formatNs(bench.candidateP99), change(bench.deltaP99)),
  ];
  if (gc?.observed && base && cand && (hasEvents(base) || hasEvents(cand))) {
    const before = formatGcColumns(base);
    const after = formatGcColumns(cand);
    for (const [index, column] of before.entries()) {
      columns.push({
        heading: index ? column.heading : gcLabel(cand, 'perIteration'),
        baseline: collection(column, base),
        candidate: collection(after[index], cand),
        delta: index ? '' : change(gc.delta),
      });
    }
  } else {
    columns.push(
      metric(
        gcLabel(cand, gc?.observed ? 'perIteration' : undefined),
        gc ? cost(gc.baseline) : '—',
        gc ? cost(gc.candidate) : '—',
        change(gc?.delta)
      )
    );
  }
  columns.push(
    metric(
      heap?.source === 'replay' ? 'heap replay' : 'heap',
      heap ? bytes(heap.baseline) : '—',
      heap ? bytes(heap.candidate) : '—',
      change(heap?.delta)
    )
  );

  // Keep each measurement aligned across runs. Wrap whole columns on narrow screens.
  const widths = columns.map(({ heading, baseline, candidate, delta }) =>
    Math.max(...[heading, baseline.value, candidate.value, delta].map(textWidth))
  );
  const total = '\x1b[48;5;236m' + WHITE;
  for (let first = 0; first < columns.length;) {
    const positions = new Map<number, number>();
    let edge = width;
    const left = first === 0 ? 11 + widths[0] + 8 : 11;
    if (first === 0) positions.set(0, 11);
    let end = first || 1;
    while (end < columns.length && edge - widths[end] >= left) {
      edge -= widths[end] + 2;
      end++;
    }
    if (!first && end < columns.length && end > 2) end = 2;
    if (end === first) end++;
    const start = Math.max(1, first);
    const remaining = width - left - widths.slice(start, end).reduce((sum, value) => sum + value, 0);
    const gap = Math.min(5, Math.floor(remaining / Math.max(1, end - start - 1)));
    let right = width;
    for (let i = end - 1; i >= start; i--) {
      right = Math.max(11, right - widths[i]);
      positions.set(i, right);
      right -= i === start ? 2 : gap;
    }
    const graphX = 11 + widths[0] + 2;
    const graphs =
      first === 0
        ? renderDistributions(
            bench.baselineSamples,
            bench.candidateSamples,
            Math.min(24, right - graphX)
          )
        : undefined;
    for (const [index, x] of positions) {
      canvas.put(y, x, columns[index].heading, GRAY, Math.min(widths[index], width - x), true);
    }
    y++;
    for (const side of ['baseline', 'candidate'] as const) {
      const color = side === 'baseline' ? CYAN : MAGENTA;
      canvas.put(y, 0, side, color);
      if (graphs) canvas.put(y, graphX, terminalText(graphs[side]), color);
      let height = 1;
      let detailRight = width;
      for (const [index, x] of positions) {
        const { value, detail } = columns[index][side];
        const size = Math.min(widths[index], width - x);
        canvas.put(y, x, value, '', size, true);
        if (!detail) continue;
        // Detail rows only hold GC metrics. Let long frequencies use the space to the left.
        const edge = Math.min(x + size, detailRight);
        const lines = wrapText(detail, edge);
        lines.forEach((line, i) => canvas.put(y + i + 1, 0, line, GRAY, edge, true));
        detailRight = edge - Math.max(...lines.map(textWidth)) - 2;
        height = Math.max(height, 1 + lines.length);
      }
      y += height;
    }
    canvas.fill(y, total);
    for (const [index, x] of positions) {
      canvas.put(y, x, columns[index].delta, WHITE, Math.min(widths[index], width - x), true);
    }
    y++;
    first = end;
  }
  return y;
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
  const { symbol, color } = style(bench);
  const badge =
    bench.kind === 'eligible' ? ` change ${formatDelta(bench.hl)}   p ${pValue(bench.p)} ` : '';
  const title =
    bench.key.group && bench.key.group !== name(bench)
      ? `${bench.key.group} › ${name(bench)}`
      : name(bench);
  canvas.put(0, 0, symbol, color);
  let y = 0;
  for (const line of wrapText(title, width - 2)) canvas.put(y++, 2, line, BOLD);
  if (badge) {
    const row = textWidth(title) + textWidth(badge) + 3 <= width ? 0 : y++;
    canvas.fill(row, '\x1b[48;5;236m' + GRAY, width - textWidth(badge));
    canvas.put(row, width - textWidth(badge), badge);
  }
  const note = (text: string, color = GRAY) => {
    for (const line of wrapText(text, width)) canvas.put(y++, 0, line, color);
  };
  const warnings = bench.kind === 'eligible' ? (bench.warnings ?? []) : [];
  for (const line of [...environment, ...wrapWarnings(warnings, width)]) {
    canvas.put(y++, 0, line, YELLOW);
  }
  if (bench.kind === 'eligible') {
    y = measurements(canvas, bench, Math.max(2, y));
    canvas.put(y, 0, '─'.repeat(width), DARK_GRAY);
    y++;
    if (width >= 71) {
      const panelWidth = Math.floor((width - 3) / 2);
      consistency(canvas, bench, y, 0, panelWidth);
      spread(canvas, bench, result, config, y, panelWidth + 3, width - panelWidth - 3);
      y += 4;
    } else {
      consistency(canvas, bench, y, 0, width);
      y += 5;
      spread(canvas, bench, result, config, y, 0, width);
      y += 4;
    }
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
  const counts = new Map<string, { label: string; symbol: string; color: string; count: number }>();
  for (const bench of result.benches) {
    const appearance = style(bench);
    const label = bench.kind === 'changed' ? 'changed' : appearance.label;
    const item = counts.get(label);
    if (item) item.count++;
    else counts.set(label, { ...appearance, label, count: 1 });
  }
  return [...counts.values()];
}

export function comparisonSummary(result: CompareResult): string {
  return (
    summaryItems(result)
      .map(({ label, count }) => `${count} ${label}`)
      .join('  ') || 'no benchmarks'
  );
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
  const header = 1 + (pinned ? warnings.length : 0);
  const details = detailLines(result, config, selected, innerWidth, colors, pinned ? [] : warnings);
  const detailHeight = Math.min(
    details.length + 1,
    innerWidth >= 71 ? 16 : 24,
    height - 8,
    height - header - 4
  );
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
  const runtimeX = 12;
  const runtime = runtimeLabel(result.hardware.runtime);
  canvas.put(0, runtimeX, runtime, GRAY, textWidth(runtime));
  const contextX = runtimeX + textWidth(runtime) + 2;
  const namesWidth = width - contextX - 1;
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
  const listColumns = innerWidth >= 71 ? [innerWidth - 41, 11, 11, 7, 8] : [innerWidth - 23, 11, 10];
  const listRow = (row: number, values: string[], styles: string[]) => {
    let x = 1;
    values.forEach((value, index) => {
      canvas.put(row, x, value, styles[index] ?? '', listColumns[index], index > 0);
      x += listColumns[index] + 1;
    });
  };
  listRow(
    header,
    innerWidth >= 71
      ? ['benchmark', 'baseline', 'candidate', 'change', 'p']
      : ['benchmark', 'candidate', 'change'],
    [GRAY, GRAY, GRAY, GRAY, GRAY]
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
    const { symbol, color, label } = style(bench);
    const active = entry.index === selected;
    if (active) canvas.fill(row, '\x1b[48;5;236m' + WHITE);
    const title = `${active ? '›' : ' '} ${symbol} ${name(bench)}`;
    if (bench.kind === 'eligible' || bench.kind === 'changed') {
      const delta = bench.kind === 'eligible' ? formatDelta(bench.hl) : '—';
      listRow(
        row,
        innerWidth >= 71
          ? [
              title,
              formatNs(bench.baselineP50),
              formatNs(bench.candidateP50),
              delta,
              bench.kind === 'eligible' ? pValue(bench.p) : '—',
            ]
          : [title, formatNs(bench.candidateP50), delta],
        innerWidth >= 71
          ? [active ? WHITE : '', GRAY, '', color, GRAY]
          : [active ? WHITE : '', '', color]
      );
    } else {
      listRow(
        row,
        innerWidth >= 71 ? [title, '—', '—', label, '—'] : [title, '—', label],
        innerWidth >= 71 ? ['', GRAY, GRAY, color, GRAY] : ['', GRAY, color]
      );
    }
    canvas.put(row, 3, symbol, color, 1);
  });
  canvas.put(detailTop - 1, 1, '━'.repeat(innerWidth), DARK_GRAY);
  const position = `${result.benches.length ? selected + 1 : 0}/${result.benches.length}`;
  const summary = summaryItems(result);
  const summaryWidth = textWidth(comparisonSummary(result));
  const keys = maxDetailOffset
    ? `↑↓ select  [ ] details ${detailOffset + 1}/${maxDetailOffset + 1}`
    : '↑↓ select  pgup pgdn page';
  let controls = `${keys}  esc / q exit  ${position}`;
  if (summaryWidth + textWidth(controls) + 3 > innerWidth) {
    controls = `↑↓${maxDetailOffset ? '  [ ] details' : ' select'}  q exit  ${position}`;
  }
  const compact = summaryWidth + textWidth(controls) + 3 > innerWidth;
  if (compact) controls = `↑↓${maxDetailOffset ? ' [ ]' : ''}  q exit  ${position}`;
  const controlsX = width - textWidth(controls);
  let summaryX = 1;
  for (const item of summary) {
    const text = `${item.count} ${compact ? item.symbol : item.label}`;
    canvas.put(height - 1, summaryX, text, item.color, controlsX - summaryX - 2);
    summaryX += textWidth(text) + (compact ? 1 : 2);
  }
  if (!summary.length) canvas.put(height - 1, 1, 'no benchmarks', GRAY, controlsX - 3);
  canvas.put(height - 1, controlsX, controls, GRAY);
  const lines = canvas.lines(colors);
  for (let i = 0; i < detailHeight - 1; i++) {
    lines[detailTop + i] = ' ' + (details[detailOffset + i] ?? ' '.repeat(innerWidth));
  }
  return { lines, selected, listOffset, detailOffset, maxDetailOffset, pageSize };
}
