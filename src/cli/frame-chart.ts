import { framePeaks } from '../bench/format/frames.ts';
import type { FrameProfile } from '../bench/frames.ts';
import { BLACK, CYAN, DARK_GRAY, GRAY, MAGENTA, YELLOW } from '../utils/ansi.ts';
import { formatNs } from '../utils/units.ts';
import type { TerminalCanvas } from './terminal.ts';

export function frameChart(
  canvas: TerminalCanvas,
  profile: FrameProfile,
  y: number,
  colors: boolean
) {
  const height = 5;
  const left = 11;
  const width = canvas.width - left;
  const series = [
    { metric: 'intervalMs', color: CYAN, background: '\x1b[46m', block: '█' },
    { metric: 'workMs', color: YELLOW, background: '\x1b[43m', block: '▒' },
    { metric: 'gpuMs', color: MAGENTA, background: '\x1b[45m', block: '▓' },
  ] as const;
  const layers = series.flatMap((s) => {
    if (!profile.traces.every((trace) => trace[s.metric]?.length === profile.frames)) return [];
    const peaks = framePeaks(profile, s.metric, width);
    return peaks.every(Number.isFinite) ? [{ ...s, peaks }] : [];
  });
  const max = Math.max(...layers.flatMap(({ peaks }) => peaks));
  const budget = profile.loop === 'uncapped' ? 0 : 1000 / profile.hz;
  // Align the budget with a row boundary so the dashes leave bar tips visible.
  const budgetRows = Math.min(height - 1, Math.floor((budget / max) * height));
  const limit = budgetRows ? (budget * height) / budgetRows : max;
  const budgetRow = height - budgetRows;

  canvas.put(y, 0, formatNs(limit * 1e6), DARK_GRAY, left - 2, true);
  if (budgetRows) canvas.put(y + budgetRow, 0, formatNs(budget * 1e6), GRAY, left - 2, true);
  if (budgetRows !== 1) canvas.put(y + height - 1, 0, '0', DARK_GRAY, left - 2, true);
  for (let row = 0; row < height; row++)
    canvas.put(y + row, left - 1, row === budgetRow ? '┼' : '│', DARK_GRAY);

  // All bars start at zero. Shorter bars cover the base of taller ones.
  for (let x = 0; x < width; x++) {
    const bars = layers
      .map((layer) => {
        const peak = layer.peaks[Math.floor((x * layer.peaks.length) / width)];
        const units = peak > 0 ? Math.max(1, Math.round((peak / limit) * height * 8)) : 0;
        return { ...layer, units };
      })
      .sort((a, b) => b.units - a.units);
    for (let row = 0; row < height; row++) {
      const base = (height - row - 1) * 8;
      const full = bars.findLast((bar) => bar.units >= base + 8);
      const tip = bars.find((bar) => bar.units > base && bar.units < base + 8);
      if (tip && (colors || !full)) {
        canvas.put(
          y + row,
          left + x,
          ' ▁▂▃▄▅▆▇'[tip.units - base],
          (full?.background ?? '') + tip.color
        );
      } else if (row === budgetRow && x % 2 === 0) {
        canvas.put(y + row, left + x, '▔', full ? full.background + BLACK : GRAY);
      } else if (full) {
        canvas.put(y + row, left + x, colors ? '█' : full.block, full.background + full.color);
      }
    }
  }

  const ticks = Math.min(profile.frames - 1, width >= 60 ? 4 : 2);
  for (let i = 0; i <= ticks; i++) {
    const frame = Math.max(1, Math.round((i * profile.frames) / (ticks || 1)));
    const label = '#' + frame;
    const center = Math.floor(((frame - 0.5) * width) / profile.frames);
    const x = Math.max(0, Math.min(width - label.length, center - Math.floor(label.length / 2)));
    canvas.put(y + height, left + x, label, DARK_GRAY);
  }
}
