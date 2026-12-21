import { error } from './utils.ts';

export function usage(): string {
  return `labs runs the benchmarks under benchDir and saves the result.

Usage
  labs [files...] [options]     Run benches, selected by file name or @tag
  labs run [files...]           Same as labs
  labs list                     List saved results
  labs compare [name] [-l]      Compare a saved result against the baseline
  labs compare <base> <name>    Compare two saved results
  labs inspect [files...]       Show what V8 did with each bench, Node only
  labs baseline [name]          Set the baseline result
  labs delete <name>            Delete a saved result
  labs prune                    Remove results recorded on an unstable clock
  labs clear                    Delete all saved results

Options
  -n, --name <name>             Save under this name
  -m, --message <text>          Describe the saved result
  -F, --filter <name>           Only the benches matching this group or bench name
  -f, --force                   Overwrite an existing result with the same name
  -b, --baseline                Set the saved result as the baseline
  -c, --compare                 Compare the saved result against the baseline
      --quick                   Record one block without setting a baseline
      --blocks <n>              Fresh process blocks per bench
      --runtime <name>          Run only this runtime (node, chrome, firefox, webkit, bun)
      --against <rev|dir>       Run that tree interleaved with the working tree and compare
      --candidate <rev|dir>     Measure that tree instead of the working checkout
  -l, --last                    Replay the last compared pair, compare only
      --no-save                 Run without saving
      --json                    Print judged results as JSON
      --fail-on-slower          Exit 1 on a slowdown, 2 on an incomplete comparison
      --bytecode                List the bytecode of each bench and what it calls, inspect only
      --object-layouts          Record constructor and property names for object shapes, inspect only
  -h, --help                    Show this help`;
}

/** Validate options and return the positional arguments in order. */
export function checkOptions(command: string, args: string[]): string[] {
  const accepted: Record<string, { flags: string[]; values: string[] }> = {
    run: {
      flags: [
        '-f',
        '--force',
        '-b',
        '--baseline',
        '-c',
        '--compare',
        '--no-save',
        '--json',
        '--fail-on-slower',
        '--quick',
      ],
      values: [
        '-n',
        '--name',
        '-m',
        '--message',
        '--blocks',
        '--runtime',
        '--against',
        '--candidate',
        '-F',
        '--filter',
      ],
    },
    compare: { flags: ['-l', '--last', '--json', '--fail-on-slower'], values: [] },
    inspect: {
      flags: ['--json', '--bytecode', '--object-layouts'],
      values: ['--runtime', '-F', '--filter'],
    },
  };
  const positionals: string[] = [];
  const { flags, values } = accepted[command] ?? { flags: [], values: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('-')) {
      positionals.push(arg);
      continue;
    }
    const name = arg.split('=')[0];
    if (name === '--run' || name === '--runs')
      error('`--run`/`--runs` are no longer supported; labs is single-run only');
    if (values.includes(name)) {
      if (name === arg) i++;
      continue;
    }
    if (!flags.includes(name))
      error(`Unknown option "${name}" for labs ${command}. Run labs --help for usage`);
  }
  return positionals;
}
