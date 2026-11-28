import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { never_optimize } from './lib/runtime.ts';
import { codeLogLines } from './node-code-log.ts';
import type { DeoptWindow, MeasureOptions, SamplingDeopt } from './types.ts';

/**
 * Bracket sampling in V8's code log so its bailouts can be matched to the
 * workload and its sampling loop. V8 keeps the log open without sharing until
 * the process exits, which Windows enforces, so the worker only marks the log
 * and its parent reads it afterwards with readNodeDeopts.
 */
export function markNodeDeopts(inspect = false): NonNullable<MeasureOptions['$deopts']> {
  // V8's profiler writes a stack per tick. Inspect only reads stacks between the marks.
  const ticks =
    inspect &&
    !process.execArgv.some((flag) =>
      /^--(?:freeze-flags-after-init|(?:abort|exit)-on-contradictory-flags)$/.test(
        flag.replaceAll('_', '-')
      )
    )
      ? setFlagsFromString
      : undefined;
  ticks?.('--no-prof-cpp');
  // oxlint-disable-next-line typescript/no-implied-eval
  const location = new Function(
    'fn',
    'return %FunctionGetScriptId(fn) + "," + %FunctionGetScriptSourcePosition(fn)'
  ) as (fn: Function) => string;
  // Compiling a named function writes a code creation record at this point of the log.
  // oxlint-disable-next-line typescript/no-implied-eval
  const mark = (name: string) => new Function(`return function ${name}() {}`)()();
  let windows = 0;
  return (functions) => {
    const targets = functions.map(location);
    let id = -1;
    const start = () => {
      ticks?.('--prof-cpp');
      mark(`labsDeoptStart${(id = windows++)}`);
    };
    // The warmup loop also finishes, before any window has started.
    const finish = () => {
      if (id !== -1) {
        mark(`labsDeoptFinish${id}`);
        ticks?.('--no-prof-cpp');
      }
    };
    // The sampling loop calls finish from its compiled body. Inlined there, the
    // first real mark would bail the loop out inside the window it closes.
    never_optimize(start);
    never_optimize(finish);
    return { start, finish, observed: () => ({ id, targets }) };
  };
}

/** Resolve the windows a finished worker marked in the code logs of a directory. */
export function readNodeDeopts(directory: string): (window: DeoptWindow) => SamplingDeopt {
  const logs = readdirSync(directory)
    .filter((name) => name.endsWith('-code.log'))
    .map((name) => join(directory, name));
  return ({ id, targets }) => {
    // Other isolates of the worker write logs of their own with overlapping
    // script IDs. Only the log holding both marks belongs to the benchmark.
    for (const log of logs) {
      const tracked = new Map<string, 'workload' | 'harness'>();
      let observed: SamplingDeopt = false;
      let recording = false;
      let compiled = '';
      for (const line of codeLogLines(log)) {
        if (line.startsWith('code-creation,')) {
          if (line.includes(`,labsDeoptStart${id} `)) recording = true;
          if (recording && line.includes(`,labsDeoptFinish${id} `)) return observed;
          const address = line.split(',', 5)[4];
          tracked.delete(address);
          compiled = /,\*'?$/.test(line) ? address : '';
        } else if (line.startsWith('code-source-info,')) {
          const [, address, script, position] = line.split(',', 4);
          if (address === compiled) {
            const index = targets.indexOf(script + ',' + position);
            if (index !== -1) tracked.set(address, index === 0 ? 'workload' : 'harness');
          }
        } else if (line.startsWith('code-move,')) {
          const [, from, to] = line.split(',');
          const target = tracked.get(from);
          tracked.delete(from);
          if (target) tracked.set(to, target);
          else tracked.delete(to);
        } else if (line.startsWith('code-delete,')) {
          tracked.delete(line.split(',')[1]);
        } else if (recording && line.startsWith('code-deopt,')) {
          const [, , , address, , , kind] = line.split(',', 7);
          const target = tracked.get(address);
          if (target && observed !== 'workload' && /^deopt-(eager|lazy|soft)$/.test(kind))
            observed = target;
        }
      }
    }
    return false;
  };
}
