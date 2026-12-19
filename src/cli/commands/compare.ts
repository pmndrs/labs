import { isCancel, select } from '@clack/prompts';
import { compare, comparisonExitCode, type ComparisonInput } from '../../compare.ts';
import {
  getBaseline,
  getLastComparison,
  isEnvironmentStable,
  listResults,
  loadResult,
  resultExists,
  resultMedianFreq,
  setLastComparison,
} from '../../store.ts';
import { CYAN, DIM, RESET } from '../../utils/ansi.ts';
import { showCompareReport } from '../compare-screen.ts';
import { compareJson } from '../json.ts';
import { isInteractiveTerminal } from '../screen.ts';
import type { CLIContext } from '../types.ts';
import { dateHint, error, gitHint } from '../utils.ts';

/** Resolve missing results as comparison inputs so known failures still count. */
export function savedInput(
  labsDir: string,
  name: string | undefined,
  missing: string
): ComparisonInput {
  if (!name) return { name: '', unavailable: missing };
  if (!resultExists(labsDir, name)) return { name, unavailable: `No saved result named "${name}"` };
  return loadResult(labsDir, name);
}

/** Every comparison uses the same verdicts for display, replay and exit status. */
export async function reportComparison(
  ctx: CLIContext,
  baseline: ComparisonInput,
  candidate: ComparisonInput,
  options: { json: boolean; failOnSlower: boolean; saved: boolean }
) {
  if (options.saved && 'files' in baseline && 'files' in candidate) {
    if (baseline.name === candidate.name)
      baseline = { name: baseline.name, unavailable: 'Saved result is the baseline' };
    else setLastComparison(ctx.labsDir, baseline.name, candidate.name);
  }
  const result = compare(baseline, candidate, ctx.config);
  const code = comparisonExitCode(result, options.failOnSlower);
  if (code) process.exitCode = code;
  if (options.json) return compareJson(result);
  await showCompareReport(result, ctx.config);
}

export async function runCompareCommand(ctx: CLIContext, args: string[]): Promise<void> {
  const names = args.filter((arg) => !arg.startsWith('-'));
  const json = args.includes('--json');
  // In JSON mode stdout carries only the JSON document, so messages go to stderr
  if (json) console.log = console.error;
  let compareBaselineName: string | undefined;
  let candidateName: string | undefined;

  // Replaying needs no baseline pointer: the stored pair may come from a
  // `--against` run, which never sets one.
  if (names.length > 2) error('bench compare takes at most two result names');
  const lastRequested = args.includes('--last') || args.includes('-l');
  if (lastRequested) {
    const last = getLastComparison(ctx.labsDir);
    compareBaselineName = last?.baselineName;
    candidateName = last?.candidateName;
    if (last)
      console.log(
        `${CYAN}labs${RESET} ${DIM}(replaying last compare: ${compareBaselineName} -> ${candidateName})${RESET}`
      );
  } else if (names.length === 2) {
    [compareBaselineName, candidateName] = names;
  } else {
    compareBaselineName = getBaseline(ctx.labsDir);
    candidateName = names[0];
  }

  if (!names.length && compareBaselineName && !candidateName && !json && isInteractiveTerminal()) {
    const baselineName = compareBaselineName;
    const all = listResults(ctx.labsDir);
    const candidates = all.filter((r) => r.name !== baselineName);
    const latestCandidate = candidates.at(-1);
    if (latestCandidate) {
      const baselineResult = all.find((r) => r.name === baselineName);
      const baselineFreq = baselineResult ? resultMedianFreq(baselineResult) : 0;
      const chosen = await select({
        message: `Select result to compare against baseline "${baselineName}"`,
        options: candidates.map((r) => {
          const hints: string[] = [];
          const dh = dateHint(r);
          if (dh) hints.push(dh);
          if (r.git) hints.push(gitHint(r.git));
          if (r.name === latestCandidate.name) hints.push('latest');
          const freq = resultMedianFreq(r);
          if (baselineFreq > 0 && freq > 0) {
            const diff = (freq - baselineFreq) / baselineFreq;
            const sign = diff >= 0 ? '+' : '';
            hints.push(`clk: ${sign}${(diff * 100).toFixed(1)}%`);
          }
          if (!isEnvironmentStable(r)) hints.push('unstable');
          return {
            value: r.name,
            label: r.name,
            hint: hints.length > 0 ? hints.join(', ') : undefined,
          };
        }),
        initialValue: latestCandidate.name,
      });
      if (isCancel(chosen)) {
        console.log(`${DIM}Cancelled${RESET}`);
        return;
      }
      candidateName = chosen as string;
    }
  }

  try {
    const baseline = savedInput(
      ctx.labsDir,
      compareBaselineName,
      lastRequested ? 'No previous comparison found' : 'No baseline set'
    );
    const candidate = savedInput(ctx.labsDir, candidateName, 'No candidate result selected');
    const output = await reportComparison(ctx, baseline, candidate, {
      json,
      failOnSlower: args.includes('--fail-on-slower'),
      saved: true,
    });
    if (output) process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  } catch (e: any) {
    error(e.message);
  }
}
