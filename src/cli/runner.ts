import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve as resolveModule } from 'import-meta-resolve';
import { pairFrameProbes } from '../calibration.ts';
import {
  compare,
  comparisonExitCode,
  unavailableComparison,
  type CompareResult,
} from '../compare.ts';
import type { Inspection } from '../bench/types.ts';
import { fullBlockCount, type LabsConfig } from '../config.ts';
import { RuntimeLaunchError } from '../runtime-error.ts';
import { collectDiagnostics, emptyDiagnostics, printReportBox, printRunSummary } from '../report.ts';
import {
  type FreqSample,
  type GitInfo,
  type SavedContext,
  type SavedFile,
  type SavedResult,
  type WorkerResult,
  clearResults,
  getBaseline,
  getLabsDir,
  loadResult,
  resultExists,
  saveResult,
  setBaseline,
  setLastComparison,
  trimStats,
  uniqueResultName,
} from '../store.ts';
import { BLUE, CYAN, DIM, GREEN, RED, RESET, YELLOW } from '../utils/ansi.ts';
import { runBaselineCommand } from './commands/baseline.ts';
import { runCompareCommand } from './commands/compare.ts';
import { checkOptions, usage } from './help.ts';
import { runDeleteCommand } from './commands/delete.ts';
import { runListCommand } from './commands/list.ts';
import { runPruneCommand } from './commands/prune.ts';
import { showCompareReport } from './compare-screen.ts';
import {
  type BenchStatus,
  type ProgressEvent,
  LiveView,
  applyEvent,
  createProgress,
  finishFile,
  renderProgress,
  startFile,
} from './progress.ts';
import { showInspectReport } from './inspect-view.ts';
import { compareJson, inspectJson, runJson } from './json.ts';
import { showRunReport } from './run-screen.ts';
import { runStatus } from './run-view.ts';
import { isInteractiveTerminal } from './screen.ts';
import { error, fileHasAnyTag, gitHint } from './utils.ts';
import { type WorkerSpec, runWorkers } from './workers.ts';
import { type Checkout, captureGitInfo, openSide, repoRoot } from './worktree.ts';

function freqSample(workerResult: WorkerResult, file: string): FreqSample {
  const runFreq = workerResult.context.cpu.freq;
  return { file, runFreq, postFreq: workerResult.environment?.postFreq ?? runFreq };
}

const WORKER_EXT = import.meta.url.endsWith('.ts') ? 'ts' : 'mjs';
const WORKER = fileURLToPath(new URL(`../worker.${WORKER_EXT}`, import.meta.url));

function globBenchFiles(dir: string, pattern: string, resultsDir: string): string[] {
  const match = pattern.replace(/^(?:\.\/)+/, '');
  const results: string[] = [];

  function walk(current: string) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '.labs' && full !== resultsDir) walk(full);
      } else if (
        entry.isFile() &&
        posix.matchesGlob(relative(dir, full).split(sep).join('/'), match)
      ) {
        results.push(full);
      }
    }
  }

  walk(dir);
  return results.sort();
}

/** Resolve the counters module from the config file so the project's own install is used. */
function resolveCounters(specifier: string, configPath: string): string {
  try {
    return resolveModule(specifier, pathToFileURL(configPath).href);
  } catch {
    return specifier;
  }
}

/** Keep project aliases while loading benchmarks into the worker's Labs instance. */
async function writeBunConfig(file: string, output: string): Promise<void> {
  const { getTsconfig, createPathsMatcher } = await import('get-tsconfig');
  const config = getTsconfig(file);
  const match = config && createPathsMatcher(config);
  writeFileSync(
    output,
    JSON.stringify({
      ...(config ? { extends: config.path } : {}),
      compilerOptions: {
        ...(config?.config.compilerOptions?.baseUrl
          ? { baseUrl: resolve(dirname(config.path), config.config.compilerOptions.baseUrl) }
          : {}),
        paths: {
          ...Object.fromEntries(
            Object.keys(config?.config.compilerOptions?.paths ?? {}).map((key) => [key, match!(key)])
          ),
          '@pmndrs/labs': [join(dirname(WORKER), `index.${WORKER_EXT}`)],
        },
      },
    })
  );
}

async function loadConfig(configPath: string): Promise<LabsConfig> {
  const mod = await import(pathToFileURL(configPath).href);
  return (mod.default ?? mod) as LabsConfig;
}

type WorkerTune = Pick<
  Partial<LabsConfig>,
  | 'blockTime'
  | 'minSamples'
  | 'heap'
  | 'blocks'
  | 'counters'
  | 'runtime'
  | 'chrome'
  | 'firefox'
  | 'webkit'
  | 'bun'
  | 'snapshotTolerance'
> & { gc?: boolean };

function workerEnv(
  file: string,
  tune: WorkerTune,
  tagFilter?: string,
  resultFile?: string
): NodeJS.ProcessEnv {
  // Worker behavior is determined only by the current run configuration.
  const env: NodeJS.ProcessEnv = {
    ...(tune.runtime === 'bun' ? { BUN_JSC_useDollarVM: '1' } : {}),
    ...process.env,
    ...(tune.runtime === 'bun' ? tune.bun?.env : {}),
  };
  for (const key of Object.keys(env)) {
    if (key.startsWith('LABS_')) delete env[key];
  }
  return {
    ...env,
    LABS_BENCH_FILE: pathToFileURL(file).href,
    LABS_BLOCKS: String(tune.blocks ?? 8),
    LABS_RUNTIME: tune.runtime ?? 'node',
    ...(tune.snapshotTolerance !== undefined
      ? { LABS_SNAPSHOT_TOLERANCE: String(tune.snapshotTolerance) }
      : {}),
    ...(tune.runtime === 'chrome' || tune.runtime === 'firefox' || tune.runtime === 'webkit'
      ? { LABS_BROWSER: JSON.stringify(tune[tune.runtime] ?? {}) }
      : {}),
    ...(tune.blockTime !== undefined ? { LABS_BLOCK_TIME: String(tune.blockTime * 1e9) } : {}),
    ...(tune.minSamples !== undefined ? { LABS_MIN_SAMPLES: String(tune.minSamples) } : {}),
    ...(tune.gc === false ? { LABS_GC: '0' } : {}),
    ...(tune.heap === false ? { LABS_HEAP: '0' } : {}),
    ...(tune.counters ? { LABS_COUNTERS: tune.counters } : {}),
    ...(tagFilter ? { LABS_GREP_TAGS: tagFilter } : {}),
    ...(resultFile ? { LABS_RESULT_FILE: resultFile } : {}),
  };
}

/** Accumulates the per file worker outputs of one tree into a saved result. */
class Collection {
  hardware = {
    cpu: null as string | null,
    arch: null as string | null,
    runtime: null as string | null,
    freq: 0,
  };
  files: SavedFile[] = [];
  inspections: Array<Inspection | undefined> = [];
  envData: FreqSample[] = [];
  diagnostics = emptyDiagnostics();
  noop: SavedResult['context'];
  minDelta: number;

  constructor(minDelta: number) {
    this.minDelta = minDelta;
  }

  collect(file: string, resultFile: string): SavedFile | undefined {
    if (!existsSync(resultFile)) return;
    const workerResult: WorkerResult = JSON.parse(readFileSync(resultFile, 'utf-8'));
    rmSync(resultFile);
    if (this.files.length === 0) {
      this.hardware = {
        cpu: workerResult.context.cpu.name,
        arch: workerResult.context.arch,
        runtime: workerResult.context.runtime,
        freq: workerResult.context.cpu.freq,
      };
      if (workerResult.context.noop) {
        this.noop = {
          version: workerResult.context.version,
          noop: {
            fn: { avg: workerResult.context.noop.fn?.avg ?? 0 },
            fn_gc: { avg: workerResult.context.noop.fn_gc?.avg ?? 0 },
          },
        };
      }
    }

    for (const trial of workerResult.benchmarks)
      for (const run of trial.runs) this.inspections.push(run.inspection);
    this.envData.push(freqSample(workerResult, file));
    collectDiagnostics(workerResult.benchmarks, this.minDelta, this.diagnostics);

    this.files.push({
      file,
      layout: workerResult.layout,
      context: trimContext(workerResult.context),
      benchmarks: workerResult.benchmarks.map((trial) => ({
        alias: trial.alias,
        group: trial.group,
        baseline: trial.baseline,
        gcMode: trial.gcMode ?? true,
        groupName: trial.groupName,
        kind: trial.kind ?? 'static',
        style: trial.style ?? { compact: false, highlight: false },
        runs: trial.runs.map((run) => ({
          name: run.name,
          args: run.args,
          ...(run.stats ? { stats: trimStats(run.stats) } : {}),
          ...(run.error !== undefined ? { error: run.error } : {}),
        })),
      })),
    });
    return this.files.at(-1);
  }

  get benchCount(): number {
    return this.files.reduce((n, f) => n + f.benchmarks.length, 0);
  }

  get failed(): boolean {
    return this.files.some((file) =>
      file.benchmarks.some((trial) => trial.runs.some((run) => run.error !== undefined))
    );
  }
}

/**
 * One tree a run measures. The candidate is the working checkout unless
 * `--candidate` names another tree. With `--against` a second side is the
 * reference tree, and the two run interleaved so their blocks share the same
 * minutes of machine state.
 */
interface Side {
  benchDir: string;
  cwd: string;
  git: GitInfo | undefined;
  collected: Collection;
}

/** Parse a named flag value: --flag value -> value, or undefined if flag absent. */
function flagValue(args: string[], flag: string): string | undefined {
  const joined = args.find((a) => a.startsWith(`${flag}=`));
  if (joined !== undefined) return joined.slice(flag.length + 1);
  const i = args.indexOf(flag);
  if (i === -1) return undefined;
  const next = args[i + 1];
  if (!next || next.startsWith('-')) return '';
  return next;
}

export async function runCLI(args: string[]) {
  if (args.includes('-h') || args.includes('--help')) {
    console.log(usage());
    return;
  }
  const command = [
    'list',
    'clear',
    'delete',
    'prune',
    'baseline',
    'compare',
    'run',
    'inspect',
  ].includes(args[0])
    ? args[0]
    : 'run';
  checkOptions(command, command === args[0] ? args.slice(1) : args);

  const cwd = process.cwd();
  const configCandidates = ['labs.config.ts', 'benches/labs.config.ts'].map((p) => resolve(cwd, p));
  const configPath = configCandidates.find(existsSync);
  if (!configPath) error(`labs.config.ts not found (checked: ${configCandidates.join(', ')})`);

  let config: LabsConfig;
  try {
    config = await loadConfig(configPath);
  } catch (err) {
    error(`Failed to load config: ${configPath}\n${String(err)}`);
  }

  const labsDir = getLabsDir(dirname(configPath), config.resultsDir);
  const ctx = { config, configPath, labsDir };

  // Subcommands: first arg is a known keyword - no bench run occurs.
  const subcmd = args[0];
  const subcmdArg = args[1];

  if (subcmd === 'list') {
    await runListCommand(ctx);
    return;
  }

  if (subcmd === 'clear') {
    clearResults(labsDir);
    console.log(`${GREEN}✔${RESET} Cleared all saved results`);
    return;
  }

  if (subcmd === 'delete') {
    await runDeleteCommand(ctx, subcmdArg);
    return;
  }

  if (subcmd === 'prune') {
    runPruneCommand(ctx);
    return;
  }

  if (subcmd === 'baseline') {
    await runBaselineCommand(ctx, subcmdArg);
    return;
  }

  if (subcmd === 'compare') {
    await runCompareCommand(ctx, args.slice(1));
    return;
  }

  // `bench` and `bench run` are the same command. Every run saves unless
  // asked not to.
  // `bench inspect` is a run of one block per bench that reports what the
  // engine did with each workload instead of how long it took.
  const inspecting = subcmd === 'inspect';
  const benchArgs = subcmd === 'run' || inspecting ? args.slice(1) : args;
  const shouldSave = !benchArgs.includes('--no-save');
  const json = benchArgs.includes('--json');
  const bytecode = benchArgs.includes('--bytecode');
  const benchFilter = flagValue(benchArgs, '--filter') ?? flagValue(benchArgs, '-F');
  const failOnSlower = benchArgs.includes('--fail-on-slower');
  // In JSON mode stdout carries only the JSON document, so messages go to stderr
  if (json) console.log = console.error;
  const interactive = !json && isInteractiveTerminal();

  const benchDir = resolve(dirname(configPath), config.benchDir);
  if (!existsSync(benchDir)) error(`benchDir not found: ${benchDir}`);

  const allFiles = globBenchFiles(benchDir, config.benchMatch, labsDir);
  if (allFiles.length === 0)
    error(`No bench files found matching "${config.benchMatch}" in ${benchDir}`);

  const label = (f: string) => relative(benchDir, f).replace(/\\/g, '/');

  let selected: string[];
  let tagEnv: string | undefined;

  {
    const flagTakesValue = new Set([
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
    ]);
    // Every positional is a filter token, so quoting the whole filter is optional.
    const tokens: string[] = [];
    for (let i = 0; i < benchArgs.length; i++) {
      const a = benchArgs[i];
      if (a.startsWith('-')) {
        if (flagTakesValue.has(a)) i++;
        continue;
      }
      tokens.push(...a.split(/\s+/).filter(Boolean));
    }

    const tagFilters = tokens.filter((t) => t.startsWith('@'));
    const nameFilters = tokens.filter((t) => !t.startsWith('@'));
    tagEnv = tagFilters.length > 0 ? tagFilters.join(',') : undefined;

    if (nameFilters.length > 0) {
      const normalize = (s: string) => s.toLowerCase().replace(/[-\s_]+/g, '');
      const seen = new Set<string>();
      const missing: string[] = [];
      selected = [];
      for (const token of nameFilters) {
        const norm = normalize(token);
        const match = allFiles.find((f) => normalize(label(f)).includes(norm));
        if (!match) {
          missing.push(token);
          continue;
        }
        if (!seen.has(match)) {
          seen.add(match);
          selected.push(match);
        }
      }
      if (missing.length > 0) {
        error(
          `No file matching: ${missing.join(', ')}. Available: ${allFiles.map(label).join(', ')}`
        );
      }
    } else {
      selected = allFiles;
    }

    if (tagFilters.length > 0) {
      selected = selected.filter((file) => fileHasAnyTag(readFileSync(file, 'utf-8'), tagFilters));
    }
    if (selected.length === 0) {
      error(
        `No bench files matched the provided filters. Available: ${allFiles.map(label).join(', ')}`
      );
    }

    if (!interactive) console.log(`${CYAN}labs${RESET}`);
  }

  const blocksFlag = flagValue(benchArgs, '--blocks');
  if (blocksFlag !== undefined && (!Number.isInteger(Number(blocksFlag)) || Number(blocksFlag) < 2)) {
    error(`Invalid --blocks value "${blocksFlag}" — expected an integer ≥ 2`);
  }
  const quick = benchArgs.includes('--quick');
  if (quick && blocksFlag !== undefined) error('Choose --quick or --blocks');
  const blocks = quick
    ? 1
    : blocksFlag !== undefined
      ? Number(blocksFlag)
      : fullBlockCount(config.blocks ?? 8);
  const runtime = flagValue(benchArgs, '--runtime') ?? config.runtime ?? 'node';
  if (
    runtime !== 'node' &&
    runtime !== 'chrome' &&
    runtime !== 'bun' &&
    runtime !== 'firefox' &&
    runtime !== 'webkit'
  ) {
    error(`Invalid runtime "${runtime}". Expected node, chrome, bun, firefox, or webkit`);
  }
  if (inspecting && runtime !== 'node')
    error('bench inspect reads V8 logs and only supports the node runtime');
  if (runtime !== 'node' && config.counters) {
    error('Hardware counters are only supported with the node runtime');
  }

  const benchTune: WorkerTune = {
    blockTime: config.blockTime,
    minSamples: config.minSamples,
    gc: typeof config.gc === 'boolean' ? config.gc : (config.gc?.[runtime] ?? true),
    heap: config.heap,
    blocks,
    runtime,
    chrome: config.chrome,
    firefox: config.firefox,
    webkit: config.webkit,
    bun: config.bun,
    snapshotTolerance: config.snapshotTolerance,
    counters: config.counters && resolveCounters(config.counters, configPath),
  };

  const description = flagValue(benchArgs, '-m') ?? flagValue(benchArgs, '--message');
  const setAsBaseline = benchArgs.includes('--baseline') || benchArgs.includes('-b');
  if (quick && setAsBaseline)
    error('A quick run cannot be a baseline. Drop --quick to record a full run.');
  const shouldCompare = benchArgs.includes('--compare') || benchArgs.includes('-c');

  // `--against <rev|dir>` runs the candidate and the reference tree
  // interleaved, then compares the reference to the candidate. It is a self
  // contained A/B, so the baseline pointer is neither read nor set.
  // `--candidate <rev|dir>` measures that tree in place of the working checkout.
  const againstSpec = flagValue(benchArgs, '--against');
  const candidateSpec = flagValue(benchArgs, '--candidate');
  if (againstSpec === '') error('--against needs a git revision or directory, e.g. --against main');
  if (candidateSpec === '') error('--candidate needs a git revision or directory');
  if (againstSpec && (setAsBaseline || shouldCompare)) {
    error('--against compares the two runs directly; drop --baseline/--compare');
  }
  if ((againstSpec || candidateSpec) && !captureGitInfo(dirname(configPath))) {
    error('--against and --candidate need a git repository');
  }

  // Trees are released on every exit path, including `error()` and interrupts.
  const checkouts: Checkout[] = [];
  process.once('exit', () => {
    for (const c of checkouts) c.dispose();
  });
  const open = (spec: string) => {
    try {
      const checkout = openSide(dirname(configPath), spec, benchDir);
      checkouts.push(checkout);
      return checkout;
    } catch (e: any) {
      error(e.message);
    }
  };
  const side = (checkout: Checkout): Side => ({
    benchDir: join(checkout.dir, relative(repoRoot(dirname(configPath)), benchDir)),
    cwd: join(checkout.dir, relative(repoRoot(dirname(configPath)), cwd)),
    git: checkout.git,
    collected: new Collection(config.minDelta),
  });

  const candidate: Side = candidateSpec
    ? side(open(candidateSpec))
    : {
        benchDir,
        cwd,
        git: captureGitInfo(dirname(configPath)),
        collected: new Collection(config.minDelta),
      };
  const reference = againstSpec ? side(open(againstSpec)) : undefined;
  const sides = reference ? [candidate, reference] : [candidate];
  const git = candidate.git;

  // Default names come from the commit when in a repo (abc1234, abc1234-dirty,
  // abc1234-2, ...), falling back to a timestamp otherwise.
  const defaultName = (info = git) => {
    if (info) {
      return uniqueResultName(labsDir, `${info.commit.slice(0, 7)}${info.dirty ? '-dirty' : ''}`);
    }
    return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
  };
  const suppliedName = flagValue(benchArgs, '-n') ?? flagValue(benchArgs, '--name');
  const saveName = suppliedName ?? defaultName();

  if (quick && shouldSave && getBaseline(labsDir) === saveName)
    error('A quick run cannot overwrite the baseline. Choose another name.');
  const forceOverwrite = benchArgs.includes('--force') || benchArgs.includes('-f');
  if (shouldSave && !forceOverwrite && resultExists(labsDir, saveName)) {
    if (!interactive)
      error(
        `A result named "${saveName}" already exists. Pass --force to overwrite it or -n to pick a name`
      );
    const { confirm, isCancel } = await import('@clack/prompts');
    const overwrite = await confirm({
      message: `A result named "${saveName}" already exists. Overwrite?`,
    });
    if (isCancel(overwrite) || !overwrite) {
      console.log(`${DIM}Cancelled${RESET}`);
      return;
    }
  }

  const tmpDir = join(cwd, 'node_modules', '.cache', 'labs-tmp');
  mkdirSync(tmpDir, { recursive: true });

  const crashes: Array<{ file: string; error: string }> = [];
  // The live view lists one entry per file and side
  const entryName = (f: string, s: Side) => (reference ? `${label(f)} ${gitHint(s.git!)}` : label(f));
  const progress = createProgress(
    saveName,
    selected.flatMap((f) => sides.map((s) => entryName(f, s))),
    Date.now(),
    runtime
  );
  const view = interactive
    ? new LiveView(process.stdout, (columns, rows) =>
        renderProgress(progress, { columns, rows, now: Date.now() })
      )
    : undefined;
  // An inspection prints its own report, so its workers stay as quiet as they
  // are under the live view.
  const live =
    view || json || inspecting
      ? (entry: number) => ({
          onEvent: (event: ProgressEvent) => view && applyEvent(progress, entry, event),
          onOutput: (line: string) => (view ? view.log(line) : process.stderr.write(line + '\n')),
        })
      : undefined;
  view?.start();
  if (checkouts.length) process.once('SIGINT', () => process.exit(130));
  for (const [index, f] of selected.entries()) {
    const specs: WorkerSpec[] = [];
    const bunConfigs: string[] = [];
    const absent: string[] = [];
    const ran: Array<{ side: Side; entry: number; file: string; resultFile: string }> = [];
    for (const [i, s] of sides.entries()) {
      const file = join(s.benchDir, relative(benchDir, f));
      const entry = index * sides.length + i;
      if (!existsSync(file)) {
        absent.push(gitHint(s.git!));
        if (view) finishFile(progress, entry, Date.now(), { error: 'not present in this tree' });
        continue;
      }
      const resultFile = join(tmpDir, `${basename(f, '.ts')}-${i}-${Date.now()}.json`);
      ran.push({ side: s, entry, file: label(f), resultFile });
      if (view) startFile(progress, entry, Date.now());
      const bunConfig = runtime === 'bun' ? `${resultFile}.tsconfig.json` : undefined;
      if (bunConfig) {
        await writeBunConfig(file, bunConfig);
        bunConfigs.push(bunConfig);
      }
      specs.push({
        ...(runtime === 'bun' ? { execPath: config.bun?.executablePath ?? 'bun' } : {}),
        args:
          runtime === 'bun'
            ? [
                '--no-install',
                `--tsconfig-override=${bunConfig}`,
                ...(config.bun?.args ?? []),
                WORKER,
              ]
            : // Node advises setting a package type in every process that loads a
              // file without one, which would print the same warning for each block.
              ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', ...config.nodeFlags, WORKER],
        cwd: s.cwd,
        env: {
          ...workerEnv(file, benchTune, tagEnv, resultFile),
          ...(quick ? { LABS_QUICK: '1' } : {}),
          ...(reference ? { LABS_INTERLEAVED: '1' } : {}),
          ...(inspecting
            ? {
                LABS_INSPECT: '1',
                LABS_INSPECT_BYTECODE: bytecode ? '1' : '0',
                LABS_INSPECT_LAYOUTS: benchArgs.includes('--object-layouts') ? '1' : '0',
              }
            : {}),
          ...(benchFilter ? { LABS_GREP_NAME: benchFilter } : {}),
          ...(reference ? { LABS_LABEL: `${DIM}${gitHint(s.git!)}${RESET}` } : {}),
        },
        ...(reference ? { name: gitHint(s.git!) } : {}),
        ...(live ? { live: live(entry) } : {}),
      });
    }
    if (!live) {
      const pairing = reference ? ` ${DIM}${gitHint(git!)} ⇄ ${gitHint(reference.git!)}${RESET}` : '';
      console.log(`\n${BLUE}▶ ${label(f)}${RESET}${pairing}`);
    }
    if (!view) {
      for (const at of absent) {
        console.log(`${YELLOW}⚠${RESET} not present at ${at}, skipped there`);
      }
    }
    let crash: string | undefined;
    try {
      if (specs.length) await runWorkers(specs);
    } catch (err) {
      process.exitCode = 1;
      crash =
        runtime === 'bun' && (err as NodeJS.ErrnoException).syscall?.startsWith('spawn')
          ? new RuntimeLaunchError('bun', err, config.bun?.executablePath).message
          : (err as Error).message;
      crashes.push({ file: label(f), error: crash });
      if (!view) console.error(`${RED}✖${RESET} ${crash}`);
    } finally {
      for (const config of bunConfigs) rmSync(config, { force: true });
    }
    const collected = ran.map(({ side, entry, file, resultFile }) => ({
      side,
      entry,
      saved: side.collected.collect(file, resultFile),
    }));
    if (collected[0]?.saved && collected[1]?.saved)
      pairFrameProbes(collected[0].saved, collected[1].saved);
    if (!view) continue;
    for (const { side: s, entry, saved } of collected) {
      if (!saved) {
        finishFile(progress, entry, Date.now(), { error: crash ?? 'no result' });
        continue;
      }
      const noop = (saved.context ?? s.collected.noop)?.noop;
      const statuses = saved.benchmarks.map((trial): BenchStatus => {
        const runs = trial.runs.map((run) => runStatus(trial, run, noop, config.minDelta));
        return (
          runs.find((run) => run.symbol === '✗') ?? runs.find((run) => run.symbol === '⚠') ?? runs[0]
        );
      });
      finishFile(progress, entry, Date.now(), { statuses });
    }
  }
  view?.stop();
  for (const c of checkouts.splice(0)) c.dispose();

  // The other side of an interleaved run, whose readings share the same minutes.
  const partnerOf = (s: Side) => (reference ? (s === candidate ? reference : candidate) : undefined);
  const buildResult = (s: Side, name: string, description?: string): SavedResult => ({
    name,
    ...(description ? { description } : {}),
    timestamp: new Date().toISOString(),
    ...(s.git ? { git: s.git } : {}),
    hardware: s.collected.hardware,
    blocks,
    context: s.collected.noop,
    files: s.collected.files,
    environment: {
      freqs: s.collected.envData,
      ...(partnerOf(s) ? { paired: partnerOf(s)!.collected.envData } : {}),
    },
  });
  const result = buildResult(candidate, saveName, description);

  const applyOutcome = (compared: CompareResult) => {
    const code = comparisonExitCode(compared, failOnSlower);
    if (code && process.exitCode !== 1) process.exitCode = code;
  };

  if (candidate.collected.benchCount === 0) {
    const filters = [...(tagEnv?.split(',') ?? []), ...(benchFilter ? [`"${benchFilter}"`] : [])];
    const message = 'No benches ran' + (filters.length ? ' for ' + filters.join(', ') : '');
    console.log(`\n${YELLOW}⚠${RESET} ${message}${inspecting ? '' : ', nothing to save'}`);
    const compared =
      shouldCompare || reference
        ? unavailableComparison(
            result,
            reference ? gitHint(reference.git!) : (getBaseline(labsDir) ?? ''),
            message
          )
        : undefined;
    if (compared) applyOutcome(compared);
    if (json)
      emit({
        ...(!inspecting ? { name: saveName, saved: false } : {}),
        benches: [],
        crashes,
        ...(compared ? { comparison: compareJson(compared) } : {}),
      });
    return;
  }

  if (inspecting) {
    if (candidate.collected.failed) process.exitCode = 1;
    const { benches } = inspectJson(result, config, candidate.collected.inspections, bytecode);
    if (json) emit({ benches, crashes });
    else await showInspectReport(benches);
    return;
  }

  // Interactive runs keep details in the report view and close with a short summary
  const report = (s: Side, saveMsg?: string) => {
    if (json) return;
    const { files, hardware, envData, diagnostics, noop } = s.collected;
    const input = {
      files,
      envData,
      ...(partnerOf(s) ? { paired: partnerOf(s)!.collected.envData } : {}),
      cpu: hardware.cpu,
      saveMsg,
      blocks,
      minDelta: config.minDelta,
      diagnostics,
    };
    if (!interactive) return printReportBox(input);
    const counts = { passed: 0, warned: 0, failed: 0 };
    for (const file of files)
      for (const trial of file.benchmarks)
        for (const run of trial.runs) {
          const { symbol } = runStatus(trial, run, (file.context ?? noop)?.noop, config.minDelta);
          if (symbol === '✗') counts.failed++;
          else if (symbol === '✓') counts.passed++;
          else counts.warned++;
        }
    printRunSummary({ ...input, counts });
  };

  if (reference) {
    if (sides.some((s) => s.collected.failed)) process.exitCode = 1;
    if (shouldSave) saveResult(labsDir, result);
    // Named after its commit like any default run, once the candidate holds its name.
    const refResult = buildResult(reference, defaultName(reference.git));
    if (shouldSave) {
      saveResult(labsDir, refResult);
      setLastComparison(labsDir, refResult.name, saveName);
    }
    const compared = compare(refResult, result, config);
    applyOutcome(compared);

    const savedLine = (r: SavedResult) => {
      if (!shouldSave) return undefined;
      const hint = r.git ? ` ${DIM}${gitHint(r.git)}${RESET}` : '';
      const details = `${r.files.length} file${r.files.length !== 1 ? 's' : ''}`;
      return interactive
        ? `${r.name}${hint}  ${DIM}${details}${RESET}`
        : `${GREEN}✔${RESET} Saved "${r.name}"${hint} (${details})`;
    };
    const reports = () => {
      report(reference, savedLine(refResult));
      report(candidate, savedLine(result));
    };
    if (!interactive) reports();
    if (json) {
      emit({
        ...runJson(result, config, shouldSave),
        reference: runJson(refResult, config, shouldSave),
        comparison: compareJson(compared),
        crashes,
      });
      return;
    }
    await showCompareReport(compared, config);
    if (interactive) reports();
    return;
  }

  const { files } = candidate.collected;
  const checksFailed = candidate.collected.failed || crashes.length > 0;
  if (checksFailed) process.exitCode = 1;
  let markedBaseline = false;
  let saveMsg: string | undefined;
  if (shouldSave) {
    saveResult(labsDir, result);
    const isFirstSave = !quick && !getBaseline(labsDir);
    if ((setAsBaseline || isFirstSave) && !checksFailed) {
      setBaseline(labsDir, saveName);
      markedBaseline = true;
    }
    const gitNote = git && suppliedName ? ` ${DIM}${gitHint(git)}${RESET}` : '';
    const details = [
      markedBaseline ? `${CYAN}baseline${RESET}` : '',
      `${files.length} file${files.length !== 1 ? 's' : ''}`,
      checksFailed && (setAsBaseline || isFirstSave) ? `${RED}not set as baseline${RESET}` : '',
    ]
      .filter(Boolean)
      .join(', ');
    saveMsg = interactive
      ? `${saveName}${gitNote}  ${DIM}${details}${RESET}`
      : `${GREEN}✔${RESET} Saved "${saveName}"${gitNote} (${details})`;
  }
  if (!interactive) report(candidate, saveMsg);
  if (!shouldCompare && interactive) await showRunReport(result, config, shouldSave);

  let comparison: ReturnType<typeof compareJson> | null = null;
  if (shouldCompare) {
    const baselineName = getBaseline(labsDir);
    let compared: CompareResult;
    if (!baselineName || !resultExists(labsDir, baselineName)) {
      compared = unavailableComparison(
        result,
        baselineName ?? '',
        baselineName ? 'Baseline result is missing' : 'No baseline set'
      );
    } else if (shouldSave && baselineName === saveName) {
      compared = unavailableComparison(result, baselineName, 'Saved result is the baseline');
    } else {
      compared = compare(loadResult(labsDir, baselineName), result, config);
      if (shouldSave) setLastComparison(labsDir, baselineName, saveName);
    }
    applyOutcome(compared);
    if (json) comparison = compareJson(compared);
    else await showCompareReport(compared, config);
  }
  if (interactive) report(candidate, saveMsg);
  if (json)
    emit({
      ...runJson(result, config, shouldSave),
      ...(shouldSave ? { baseline: markedBaseline } : {}),
      ...(shouldCompare || shouldSave ? { comparison } : {}),
      crashes,
    });
}

function emit(output: unknown): void {
  process.stdout.write(JSON.stringify(output, null, 2) + '\n');
}

function trimContext(context: WorkerResult['context']): SavedContext {
  return {
    cpu: {
      freq: context.cpu.freq,
      name: context.cpu.name,
    },
    arch: context.arch,
    runtime: context.runtime,
    version: context.version,
    ...(context.noop
      ? {
          noop: {
            ...(context.noop.fn ? { fn: { avg: context.noop.fn.avg } } : {}),
            ...(context.noop.fn_gc ? { fn_gc: { avg: context.noop.fn_gc.avg } } : {}),
          },
        }
      : {}),
  };
}
