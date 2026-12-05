import { isLikelyOptimizedOut, samplingTiers, samplingWarning } from '../bench/diagnostics.ts';
import * as histogramFmt from '../bench/format/histogram.ts';
import { formatGcColumns } from '../bench/format/gc.ts';
import { optimizationRows } from '../bench/format/optimization.ts';
import type { LabsConfig } from '../config.ts';
import { calibrationExplainedFraction, comparisonResolution } from '../stats.ts';
import {
  isEnvironmentStable,
  type SavedBenchmarkRun,
  type SavedBenchmarkTrial,
  type SavedContext,
  type SavedResult,
} from '../store.ts';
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
import { formatBytes, formatNs } from '../utils/units.ts';
import type { TerminalFrame, TerminalViewState } from './screen.ts';
import { TerminalCanvas, textWidth, wrapText } from './terminal.ts';
import { clockBadge, runtimeLabel } from './utils.ts';

type RunEntry = {
  file: string;
  group: string;
  name: string;
  run: SavedBenchmarkRun;
  gcMode: SavedBenchmarkTrial['gcMode'];
  symbol: string;
  color: string;
  message: string;
  advice: string;
  tiers?: string;
};

/** Blocks of a GPU bench that ran at a lower clock than the fastest block, or changed clock inside. */
export function gpuClockShifts(stats: { blocks?: { freqs: number[]; spreads?: number[] } }): number {
  const { freqs = [], spreads = [] } = stats.blocks ?? {};
  const top = Math.max(...freqs);
  return freqs.filter((rate, i) => rate < top * 0.9 || (spreads[i] ?? 0) > 0.1).length;
}

/**
 * Report status for one run, shared by the report and the live progress view.
 * Only the most serious problem is reported, with advice on what to do about it.
 */
export function runStatus(
  trial: SavedBenchmarkTrial,
  run: SavedBenchmarkRun,
  noop: SavedContext['noop'],
  minDelta: number
): {
  symbol: string;
  problem?:
    | 'failed'
    | 'unmeasured'
    | 'optimized-out'
    | 'nondeterministic'
    | 'unsettled'
    | 'gpu-clock'
    | 'clock-resolution'
    | 'mixed-tiers'
    | 'deoptimized'
    | 'tier-drop'
    | 'target-not-reached'
    | 'late-optimization'
    | 'imprecise';
  message: string;
  advice: string;
  minDetectableChange?: number;
} {
  const failed = run.error !== undefined;
  if (failed) {
    const error = run.error as { message?: unknown } | null;
    return {
      symbol: '✗',
      problem: 'failed',
      message: String(error?.message ?? run.error),
      advice: '',
    };
  }
  const stats = run.stats;
  if (!stats)
    return {
      symbol: '·',
      problem: 'unmeasured',
      message: 'No measurements available',
      advice: '',
    };
  if (isLikelyOptimizedOut(stats, trial.gcMode, noop))
    return {
      symbol: '⚠',
      problem: 'optimized-out',
      message: 'likely optimized out',
      advice: 'return the result',
    };
  const warning = samplingWarning(stats);
  if (warning && !stats.varyingOutput) return { symbol: '⚠', ...warning, advice: '' };
  if (stats.kind === 'gpu') {
    // The GPU clock settles at one of a few levels per process and can move
    // mid-block. Blocks probed slower than the fastest, or split inside, ran at
    // another level. A minority leaves the median of blocks intact.
    const shifted = gpuClockShifts(stats);
    const total = stats.blocks?.freqs.length ?? 0;
    if (stats.unsettled || shifted * 2 >= Math.max(total, 1))
      return {
        symbol: '⚠',
        problem: 'gpu-clock',
        message: `GPU clock shifted (${shifted}/${total})`,
        advice: '',
      };
  }
  if (stats.varyingOutput)
    return {
      symbol: '⚠',
      problem: 'nondeterministic',
      message: 'results change between runs',
      advice: 'make the work deterministic',
    };
  const medians = stats.blocks?.medians ?? [];
  const resolution = medians.length >= 2 ? comparisonResolution(medians) : undefined;
  const precision =
    resolution === undefined
      ? ''
      : `min detectable change ±${Number((resolution * 100).toPrecision(2))}%`;
  if (stats.kind !== 'gpu' && stats.unsettled)
    return {
      symbol: '⚠',
      problem: 'unsettled',
      message: 'timings varied at the end of warm-up' + (precision ? ` · ${precision}` : ''),
      minDetectableChange: resolution,
      advice: '',
    };
  if (resolution !== undefined && resolution > minDelta) {
    // Probe readings that track the run medians point at the machine, not the bench
    const machine = calibrationExplainedFraction(medians, stats.blocks!.freqs) >= 0.5;
    return {
      symbol: '⚠',
      problem: 'imprecise',
      minDetectableChange: resolution,
      message: precision,
      advice: machine
        ? stats.kind === 'gpu'
          ? 'rerun with an idle GPU'
          : 'rerun on an idle machine'
        : 'add blocks',
    };
  }
  return {
    symbol: '✓',
    message: '',
    advice: '',
    minDetectableChange: resolution,
  };
}

function entries(result: SavedResult, config: LabsConfig): RunEntry[] {
  return result.files.flatMap((file) =>
    file.benchmarks.flatMap((trial) =>
      trial.runs.map((run) => {
        const { symbol, problem, message, advice } = runStatus(
          trial,
          run,
          (file.context ?? result.context)?.noop,
          config.minDelta
        );
        const tiers = samplingTiers(run.error === undefined ? run.stats?.optimization : undefined);
        const summary = problem === 'late-optimization' || problem === 'tier-drop' ? '' : message;
        return {
          file: file.file,
          group: trial.groupName ?? '',
          name: run.name || trial.alias || 'anonymous',
          run,
          gcMode: trial.gcMode,
          symbol,
          color: symbol === '✗' ? RED : symbol === '⚠' ? YELLOW : GREEN,
          message: summary,
          advice,
          ...(tiers.length > 1 && problem !== 'mixed-tiers' ? { tiers: tiers.join('  ') } : {}),
        };
      })
    )
  );
}

/** Growth reads with its sign, so it is never mistaken for a total. */
function signed(value: number, format: (value: number) => string): string {
  return value > 0 ? `+${format(value)}` : value < 0 ? `-${format(-value)}` : format(0);
}

function bytes(value: number): string {
  return formatBytes(value, false).replace(/\b([kmgtp]?)b\b/g, (_, unit: string) =>
    unit ? unit.toUpperCase() + 'iB' : 'B'
  );
}

function duration(value: number): string {
  return value === 0 ? '0.00 ns' : formatNs(value);
}

/** Draw the sample distribution without changing the statistics used by the report. */
function distribution(
  canvas: TerminalCanvas,
  entry: RunEntry,
  x: number,
  y: number,
  width: number
): void {
  const stats = entry.run.stats!;
  const binned = histogramFmt.bins(stats, width, 0.99);
  const histogram = histogramFmt.ascii(binned, 2, { colors: false });
  histogram.forEach((line, row) => {
    for (let index = 0; index < line.length; index++)
      canvas.put(
        y + row,
        x + index,
        line[index],
        index < binned.avg ? CYAN : index === binned.avg ? YELLOW : MAGENTA
      );
  });
  const half = Math.floor(width / 2);
  canvas.put(y + 2, x, duration(stats.min), CYAN, half);
  canvas.put(y + 2, x + half, duration(binned.max), MAGENTA, width - half, true);
}

function consistency(
  canvas: TerminalCanvas,
  entry: RunEntry,
  x: number,
  y: number,
  width: number
): void {
  width = Math.min(width, 48);
  const values = entry.run.stats?.blocks?.medians.filter(Number.isFinite) ?? [];
  canvas.put(y, x, `consistency ✦ ${values.length} runs`, GRAY, width);
  if (!values.length) {
    canvas.put(y + 2, x, 'Run medians unavailable', GRAY, width);
    return;
  }
  const min = Math.min(...values);
  const max = Math.max(...values);
  const padding = (max - min || Math.abs(max) * 0.1 || 1) * 0.08;
  const low = Math.max(0, min - padding);
  const high = max + padding;
  const bins = Array<number>(width - 2).fill(0);
  for (const value of values) bins[Math.round(((value - low) / (high - low)) * (bins.length - 1))]++;
  canvas.put(y + 2, x, '╞', DARK_GRAY);
  canvas.put(y + 2, x + width - 1, '╡', DARK_GRAY);
  bins.forEach((count, index) => {
    if (count) canvas.put(y + 2, x + index + 1, count === 1 ? '●' : '⬤', CYAN);
  });
  const half = Math.floor(width / 2);
  canvas.put(y + 3, x, duration(low), GRAY, half);
  canvas.put(y + 3, x + half, duration(high), GRAY, width - half, true);
}

function warmupHeading(stats: SavedBenchmarkRun['stats']) {
  const parts: Array<{ text: string; color: string }> = [];
  const tiers = samplingTiers(stats?.optimization);
  for (const label of tiers.length > 1 ? ['Mixed'] : tiers)
    parts.push({
      text: label,
      color:
        label === 'Mixed' ||
        label.includes(' → ') ||
        label.includes('deopt') ||
        (stats?.optimization?.target === 'TurboFan' && label.split(' ')[0] !== 'TurboFan')
          ? YELLOW
          : CYAN,
    });
  return parts;
}

function details(entry: RunEntry | undefined, width: number, state: TerminalViewState): string[] {
  const colors = state.colors !== false;
  const canvas = new TerminalCanvas(width);
  if (!entry) {
    canvas.put(0, 0, 'No benchmarks', GRAY);
    return canvas.lines(colors);
  }
  const stats = entry.run.error === undefined ? entry.run.stats : undefined;
  const badge = clockBadge(stats?.kind === 'gpu');
  const title = `${entry.symbol} ${badge.text} ${entry.name}`;
  const metrics = warmupHeading(stats);
  const summaryWidth = textWidth(metrics.map(({ text }) => text).join('  '));
  const inlineSummary =
    summaryWidth > 0 && summaryWidth + 2 + Math.min(textWidth(title), 16) <= width;
  canvas.put(0, 0, title, BOLD, inlineSummary ? width - summaryWidth - 2 : width);
  canvas.put(0, 0, entry.symbol, entry.color, 1);
  canvas.put(0, 2, badge.text, badge.style, 5);
  let y = 1;
  if (summaryWidth > width) {
    for (const { text, color } of metrics) canvas.put(y++, 0, text, color, width, true);
  } else if (metrics.length) {
    const row = inlineSummary ? 0 : y++;
    let x = width - summaryWidth;
    for (const { text, color } of metrics) {
      canvas.put(row, x, text, color);
      x += textWidth(text) + 2;
    }
  }
  const advice = entry.advice ? ` ✦ ${entry.advice}` : '';
  if (textWidth(entry.message + advice) <= width) {
    canvas.put(y, 0, entry.message, entry.color);
    canvas.put(y++, textWidth(entry.message), advice, GRAY);
  } else {
    for (const message of wrapText(entry.message, width)) canvas.put(y++, 0, message, entry.color);
    for (const line of wrapText(advice.trim(), width)) canvas.put(y++, 0, line, GRAY);
  }
  if (entry.tiers) for (const line of wrapText(entry.tiers, width)) canvas.put(y++, 0, line, YELLOW);
  if (!stats) return canvas.lines(colors);
  y++;
  const range = (
    value: { min: number; max: number } | undefined,
    format: (value: number) => string
  ) => {
    if (!value) return '—';
    const min = format(value.min);
    const max = format(value.max);
    return min.slice(min.lastIndexOf(' ')) === max.slice(max.lastIndexOf(' '))
      ? `${min.slice(0, min.lastIndexOf(' '))}–${max}`
      : `${min}–${max}`;
  };
  const gc = stats.gc;
  // GPU memory is the bench's stat. The GPU clock is the environment's and
  // sits with the CPU clock in the report.
  const gpuColumns = () => [
    {
      heading: 'vram',
      value: stats.vram === undefined ? '—' : bytes(stats.vram.resident),
      detail: stats.vram === undefined ? '—' : `${signed(stats.vram.perPass, bytes)}/pass`,
    },
  ];
  const columns: Array<{ heading: string; qualifier?: string; value: string; detail: string }> =
    stats.kind === 'gpu'
      ? gpuColumns()
      : [
          ...(gc && 'total' in gc
            ? formatGcColumns(gc).map((column) => ({
                ...column,
                value: column.qualifier ? `${column.qualifier} ${column.value}` : column.value,
              }))
            : [
                {
                  heading: 'gc',
                  value: gc ? duration(gc.p50) : entry.gcMode === false ? 'disabled' : '—',
                  detail: range(gc, duration),
                },
              ]),
          {
            heading: stats.heap?.source === 'replay' ? 'heap replay' : 'heap',
            value: stats.heap ? bytes(stats.heap.p50) : '—',
            detail: range(stats.heap, bytes),
          },
        ];
  const columnWidths = columns.map((column) =>
    Math.max(textWidth(column.heading), textWidth(column.value), textWidth(column.detail))
  );
  // Right align a row of columns with an even gap between them
  const place = (row: number[]) => {
    const xs = new Map<number, number>();
    let right = width;
    for (const index of row.toReversed()) {
      xs.set(index, right - columnWidths[index]);
      right -= columnWidths[index] + 3;
    }
    return xs;
  };
  // Each column stacks heading, value, and detail so its rows line up with avg, p75, and p99
  const putColumns = (y: number, xs: Map<number, number>) => {
    for (const [index, x] of xs) {
      const { heading, qualifier, value, detail } = columns[index];
      canvas.put(y, x, heading, GRAY, columnWidths[index], true);
      canvas.put(y + 1, x, value, '', columnWidths[index], true);
      // Qualifiers sit darker than the heading so the value stands out
      if (qualifier)
        canvas.put(
          y + 1,
          x + columnWidths[index] - textWidth(value),
          qualifier,
          DARK_GRAY,
          textWidth(qualifier)
        );
      canvas.put(y + 2, x, detail, GRAY, columnWidths[index], true);
    }
  };
  ['avg', 'p75', 'p99'].forEach((label, index) => {
    canvas.put(y + index, 0, label, GRAY, 3);
    canvas.put(
      y + index,
      5,
      duration([stats.avg, stats.p75, stats.p99][index]),
      index === 0 ? YELLOW + BOLD : GRAY,
      11
    );
  });
  const graphWidth = Math.max(
    16,
    textWidth(duration(stats.min)) + textWidth(duration(stats.max)) + 2
  );
  const all = columns.map((_, index) => index);
  const inline = place(all);
  if (inline.get(0)! >= 18 + graphWidth + 3) {
    distribution(canvas, entry, 18, y, Math.min(21, inline.get(0)! - 3 - 18));
    putColumns(y, inline);
    y += 3;
  } else {
    const graphX = width >= 18 + graphWidth ? 18 : 0;
    const graphY = graphX ? y : y + 4;
    distribution(canvas, entry, graphX, graphY, graphWidth);
    y = graphY + 3;
    // Wrap columns onto as few rows as fit below the graph
    const rows: number[][] = [];
    let used = width;
    for (const index of all) {
      if (used + 3 + columnWidths[index] > width) rows.push([]);
      used = rows.at(-1)!.length ? used + 3 + columnWidths[index] : columnWidths[index];
      rows.at(-1)!.push(index);
    }
    for (const row of rows) {
      putColumns(y, place(row));
      y += 3;
    }
  }
  if (stats.optimization && !stats.optimization.mode) {
    y++;
    const { kind, plan, optimization } = stats;
    for (const { label, value } of optimizationRows({ kind, plan, optimization })) {
      for (const line of wrapText(`${label.padEnd(12)}${value}`, width)) {
        canvas.put(y++, 0, line, GRAY);
      }
    }
  }
  canvas.put(y++, 0, '─'.repeat(width), DARK_GRAY);
  consistency(canvas, entry, 0, y, width >= 53 ? Math.floor((width - 3) / 2) : width);
  return canvas.lines(colors);
}

/** Render a completed run from the same saved data used by comparisons and replay. */
export function renderRunView(
  result: SavedResult,
  config: LabsConfig,
  state: TerminalViewState,
  saved = true
): TerminalFrame {
  const benches = entries(result, config);
  const width = Math.max(1, Math.floor(state.columns) - 1);
  const height = Math.max(1, Math.floor(state.rows));
  const canvas = new TerminalCanvas(width);
  const selected = Math.max(0, Math.min(benches.length - 1, state.selected));
  const colors = state.colors !== false;
  if (width < 39 || height < 12) {
    canvas.put(0, 0, 'resize to 40×12 · q exit', GRAY);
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
  const detailLines = details(benches[selected], innerWidth, state);
  const detailHeight = Math.min(detailLines.length + 1, innerWidth >= 71 ? 17 : 24, height - 8);
  const detailTop = height - detailHeight - 1;
  const pageSize = detailTop - 3;
  const maxDetailOffset = Math.max(0, detailLines.length - detailHeight + 1);
  const detailOffset = Math.max(0, Math.min(maxDetailOffset, state.detailOffset ?? 0));
  canvas.fill(0, '\x1b[42m' + BLACK, 1, 5);
  canvas.put(0, 1, ' RUN ', '', 5);
  const unstable = !isEnvironmentStable(result);
  if (unstable) {
    canvas.fill(0, '\x1b[43m' + BLACK, 7, 12);
    canvas.put(0, 7, ' ⚠ UNSTABLE ', '', 12);
  }
  const runtimeX = unstable ? 21 : 8;
  const runtime = runtimeLabel(result.hardware.runtime);
  canvas.put(0, runtimeX, runtime, GRAY, textWidth(runtime));
  const nameX = runtimeX + textWidth(runtime) + 2;
  canvas.put(0, nameX, result.name, CYAN, width - nameX - (saved ? 8 : 1));
  if (saved) canvas.put(0, width - 6, 'saved', GREEN, 5);
  const nameWidth = innerWidth >= 71 ? innerWidth - 40 : innerWidth - 26;
  const listRow = (y: number, label: string, bench?: RunEntry) => {
    const stats = bench?.run.error === undefined ? bench?.run.stats : undefined;
    canvas.put(y, 1, label, bench ? '' : GRAY, nameWidth);
    canvas.put(y, nameWidth + 3, bench ? (stats ? duration(stats.avg) : '—') : 'avg', GRAY, 11, true);
    canvas.put(
      y,
      nameWidth + 16,
      bench ? (stats ? duration(stats.p99) : '—') : 'p99',
      GRAY,
      11,
      true
    );
    if (innerWidth >= 71) {
      canvas.put(
        y,
        nameWidth + 29,
        bench
          ? stats?.kind === 'gpu'
            ? stats.vram === undefined
              ? '—'
              : bytes(stats.vram.resident)
            : stats?.heap
              ? bytes(stats.heap.p50)
              : '—'
          : 'memory',
        GRAY,
        12,
        true
      );
    }
  };
  listRow(1, 'benchmark');
  const rows: Array<{ text: string; index?: number; style?: string }> = [];
  let previousFile = '';
  let previousGroup = '';
  benches.forEach((bench, index) => {
    if (bench.file !== previousFile) {
      rows.push({ text: `› ${bench.file}` });
      previousFile = bench.file;
      previousGroup = '';
    }
    if (bench.group && bench.group !== previousGroup)
      rows.push({ text: `  ${bench.group}`, style: BOLD + DARK_GRAY });
    previousGroup = bench.group;
    rows.push({ text: bench.name, index });
  });
  const activeRow = Math.max(
    0,
    rows.findIndex((row) => row.index === selected)
  );
  let listOffset = Math.max(0, Math.min(state.listOffset ?? 0, rows.length - pageSize));
  if (activeRow < listOffset) listOffset = activeRow;
  if (activeRow >= listOffset + pageSize) listOffset = activeRow - pageSize + 1;
  rows.slice(listOffset, listOffset + pageSize).forEach((row, index) => {
    const y = index + 2;
    if (row.index === undefined) canvas.put(y, 1, row.text, row.style ?? BOLD, innerWidth);
    else {
      const bench = benches[row.index];
      const active = selected === row.index;
      if (active) canvas.fill(y, '\x1b[48;5;236m' + WHITE);
      const badge = clockBadge(bench.run.error === undefined && bench.run.stats?.kind === 'gpu');
      listRow(y, `${active ? '›' : ' '} ${bench.symbol} ${badge.text} ${row.text}`, bench);
      canvas.put(y, 3, bench.symbol, bench.color, 1);
      canvas.put(y, 5, badge.text, badge.style, 5);
    }
  });
  canvas.put(detailTop - 1, 1, '━'.repeat(innerWidth), DARK_GRAY);
  const warnings = benches.filter((bench) => bench.symbol === '⚠').length;
  const failed = benches.filter((bench) => bench.run.error !== undefined).length;
  const complete = benches.filter((bench) => bench.run.stats && bench.run.error === undefined).length;
  const counts = [
    [`${complete} complete`, GREEN],
    ...(warnings ? [[`${warnings} warning${warnings === 1 ? '' : 's'}`, YELLOW]] : []),
    ...(failed ? [[`${failed} failed`, RED]] : []),
  ];
  let controls = `↑↓ select  ${maxDetailOffset ? '[ ] details' : 'pgup pgdn page'}  esc / q exit  ${benches.length ? selected + 1 : 0}/${benches.length}`;
  if (textWidth(controls) + counts.reduce((sum, [text]) => sum + textWidth(text) + 2, 0) > innerWidth)
    controls = `↑↓${maxDetailOffset ? ' [ ]' : ''}  q exit  ${benches.length ? selected + 1 : 0}/${benches.length}`;
  const controlsX = width - textWidth(controls);
  let x = 1;
  for (const [label, color] of counts) {
    canvas.put(height - 1, x, label, color, controlsX - x - 2);
    x += textWidth(label) + 2;
  }
  canvas.put(height - 1, controlsX, controls, GRAY);
  const lines = canvas.lines(colors);
  for (let i = 0; i < detailHeight - 1; i++)
    lines[detailTop + i] = ' ' + (detailLines[detailOffset + i] ?? ' '.repeat(innerWidth));
  return { lines, selected, listOffset, detailOffset, maxDetailOffset, pageSize };
}
