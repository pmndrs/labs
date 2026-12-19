import type { ReadStream, WriteStream } from 'node:tty';
import { type CompareResult, printCompareReport } from '../compare.ts';
import type { LabsConfig } from '../config.ts';
import { frameMetrics, type FrameComparison } from '../frame-compare.ts';
import { comparisonSummary, renderCompareView } from './compare-view.ts';
import { isInteractiveTerminal, openReportScreen } from './screen.ts';
import { terminalText } from './terminal.ts';

/** Use the alternate screen only when both input and output are interactive. */
export async function showCompareReport(result: CompareResult, config: LabsConfig): Promise<void> {
  if (!isInteractiveTerminal() || result.environmentFailures.length || !result.benches.length) {
    printCompareReport(result, config);
    return;
  }
  await openCompareScreen(result, config);
  console.log(
    `\ncompare ${terminalText(result.baselineName)} → ${terminalText(result.candidateName)}  ${comparisonSummary(result)} ✦ ${result.outcome}\n`
  );
}

export function openCompareScreen(
  result: CompareResult,
  config: LabsConfig,
  input: ReadStream = process.stdin,
  output: WriteStream = process.stdout
): Promise<void> {
  // The screen can change metrics without changing the saved comparison or its exit code.
  const view = { ...result, benches: result.benches.slice() };
  const metrics = new Map<number, FrameComparison[]>();
  return openReportScreen(
    (state) => renderCompareView(view, config, state),
    result.benches.length,
    input,
    output,
    (selected, direction) => {
      const bench = view.benches[selected];
      if (bench?.kind !== 'frames') return false;
      const choices = metrics.get(selected) ?? frameMetrics(bench, config);
      metrics.set(selected, choices);
      const next = (choices.indexOf(bench) + direction + choices.length) % choices.length;
      view.benches[selected] = choices[next];
      return true;
    }
  );
}
