import { execFileSync, spawn } from 'node:child_process';
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { runBrowser } from '../browser-runner.ts';
import type { BlockResult } from '../browser.ts';
import { fullBlockCount } from '../config.ts';
import { getBenchRegistry } from '../index.ts';
import { median, relativeSpread, sampleStats } from '../stats.ts';
import { measure, run } from './index.ts';
import { _print } from './lib/runtime.ts';
import { measurementSchema, mergeMeasurements } from './measurements.ts';
import { replayMismatch } from './frames.ts';
import { blockJobs, runTrialAt, type B } from './main.ts';
import type { ProgressEvent } from '../cli/progress.ts';
import {
  caseId,
  type BlockJob,
  type BlockPlan,
  type GcStats,
  type Run,
  type Stats,
  type Trial,
} from './types.ts';
import { markNodeDeopts, readNodeDeopts } from './node-deopts.ts';
import { readNodeInspection } from './node-inspect.ts';
import { mergeGc } from './lib/gc.ts';
import { snapshotsDiffer } from './lib/snapshot.ts';
import { colors } from './env.ts';
import { renderReport } from './render.ts';
import { RuntimeLaunchError } from '../runtime-error.ts';

type TuneOptions = {
  min_cpu_time?: number;
  min_samples?: number;
  sample_gc?: false;
  heap?: false;
};

/** Per-block timing budgets and heap diagnostics forwarded by the CLI. */
function parseTuneEnv(): TuneOptions {
  const blockTime = Number(process.env.LABS_BLOCK_TIME);
  const minSamples = Number(process.env.LABS_MIN_SAMPLES);

  return {
    ...(Number.isFinite(blockTime) && blockTime > 0 ? { min_cpu_time: blockTime } : {}),
    ...(Number.isFinite(minSamples) && minSamples > 0 ? { min_samples: minSamples } : {}),
    ...(process.env.LABS_GC === '0' ? { sample_gc: false } : {}),
    ...(process.env.LABS_HEAP === '0' ? { heap: false } : {}),
  };
}

const file = process.env.LABS_BENCH_FILE;
if (!file) {
  console.error('LABS_BENCH_FILE env var not set');
  process.exit(1);
}

/** Quick runs and inspections only need one process. */
function blockCount(): number {
  if (process.env.LABS_INSPECT || process.env.LABS_QUICK) return 1;
  return fullBlockCount(Number(process.env.LABS_BLOCKS));
}

async function calibrateFreq(): Promise<number> {
  const r = await measure(() => {}, { batch_unroll: 1, min_cpu_time: 1e8 });
  return 1 / (r as any).avg;
}

/** Short software calibration probe recording the machine state entering a block. */
async function probeCalibrationRate(): Promise<number> {
  const r = await measure(() => {}, { batch_unroll: 1, min_cpu_time: 5e7 });
  return 1 / (r as any).avg;
}

/** The CLI's live view reads progress events as JSON lines on fd 3 instead of a printed report. */
const progress = process.env.LABS_PROGRESS === '1';

function emit(event: ProgressEvent): void {
  if (progress) writeSync(3, JSON.stringify(event) + '\n');
}

/**
 * Turn protocol. A worker spawned with an IPC channel asks its parent for the
 * CPU before each measurement and holds it until the next request or exit, so
 * the parent can alternate workers block for block. Without a channel the
 * worker runs unpaced.
 */
function takeTurn(
  phase: string | { type: 'block'; block: number; key: string } = 'turn'
): Promise<string | undefined> {
  if (!process.send) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const onMessage = (message: unknown) => {
      if (message !== 'go' && !(typeof message === 'object' && message && 'pair' in message)) return;
      process.off('message', onMessage);
      resolve(message === 'go' ? undefined : (message as { pair: string }).pair);
    };
    process.on('message', onMessage);
    process.send!(phase);
  });
}

/** Serializes Error instances the same way the `json` format does. */
function errorReplacer(_: string, v: any): any {
  if (!(v instanceof Error)) return v;
  return { name: v.name, message: String(v.message), stack: v.stack };
}

/**
 * Child mode: measure a single trial in this fresh process and write it out.
 * Skips calibration and rendering, the parent worker owns both. Records a
 * calibration rate for comparison diagnostics and replays the pilot's plan when given.
 */
async function childMain(index: number): Promise<void> {
  const dispose =
    process.env.LABS_BUN_GC === '1'
      ? await (await import('./lib/bun-gc.ts')).prepareBunGc()
      : undefined;
  try {
    const deopts = process.env.LABS_DEOPT_TRACE
      ? markNodeDeopts(!!process.env.LABS_INSPECT)
      : undefined;
    await import(file!);
    const calibrationRate = await probeCalibrationRate();
    const plans = process.env.LABS_BLOCK_PLANS
      ? (JSON.parse(process.env.LABS_BLOCK_PLANS) as BlockPlan[])
      : undefined;
    const tune = parseTuneEnv();
    const trial = await runTrialAt(
      index,
      deopts ? { ...tune, $deopts: deopts } : tune,
      plans,
      Number(process.env.LABS_ONLY_CASE)
    );
    writeFileSync(
      process.env.LABS_RESULT_FILE!,
      JSON.stringify({ trial, calibrationRate }, errorReplacer)
    );
  } finally {
    await dispose?.();
  }
}

let childSeq = 0;

/**
 * Runs one trial in a fresh child process (same script, same runtime flags,
 * `LABS_ONLY_INDEX` selecting the trial) so each bench measures against a
 * pristine engine with no JIT or heap contamination from earlier benches in the file.
 */
async function runTrialChild(
  trial: any,
  index: number,
  extraEnv: Record<string, string> = {},
  observeGc = true
): Promise<{ trial: Trial; calibrationRate: number }> {
  const resultFile = join(tmpdir(), `labs-trial-${process.pid}-${index}-${childSeq++}.json`);
  // Preserve the destinations of explicitly requested V8 logs and traces.
  const trace =
    !(globalThis as any).Bun &&
    process.execArgv.includes('--allow-natives-syntax') &&
    !process.execArgv.some((flag) =>
      /^--(?:no-)?(?:log(?:file)?(?:-|=|$)|redirect-code-traces|trace-(?:deopt|opt)|print-opt-code)/.test(
        flag
      )
    )
      ? mkdtempSync(join(tmpdir(), 'labs-deopt-'))
      : undefined;
  let traces: number | undefined;
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...extraEnv,
      ...(trace ? { LABS_DEOPT_TRACE: '1' } : {}),
      LABS_ONLY_INDEX: String(index),
      LABS_RESULT_FILE: resultFile,
    };
    if ((globalThis as any).Bun && observeGc && process.env.LABS_GC !== '0') {
      const { observeBunGc } = await import('../bun-inspector.ts');
      const child = spawn(
        process.execPath,
        ['--inspect=127.0.0.1:0', ...process.execArgv, process.argv[1]],
        {
          stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
          env: { ...env, LABS_BUN_GC: '1' },
        }
      );
      await observeBunGc(child);
    } else {
      // An inspection also needs the compiler's own account. Its traces go to
      // one file in the order they happened, which needs compilation to stay
      // on the main thread.
      if (trace && process.env.LABS_INSPECT) {
        traces = openSync(join(trace, 'traces.txt'), 'w');
        const preload = fileURLToPath(new URL('./inspect-scripts.cjs', import.meta.url));
        env.LABS_INSPECT_SCRIPTS = JSON.stringify({
          destination: join(trace, 'scripts.json'),
          nodeOptions: env.NODE_OPTIONS,
        });
        env.NODE_OPTIONS = [`--require ${JSON.stringify(preload)}`, env.NODE_OPTIONS]
          .filter(Boolean)
          .join(' ');
      }
      const flags = !trace
        ? []
        : [
            '--log-code',
            '--log-deopt',
            '--logfile-per-isolate',
            '--logfile=' + join(trace, 'code.log'),
            ...(traces === undefined
              ? [
                  '--no-log-source-code',
                  '--redirect-code-traces',
                  '--redirect-code-traces-to=' + join(trace, 'bailouts.txt'),
                ]
              : [
                  '--log-ic',
                  '--log-maps',
                  ...(process.env.LABS_INSPECT_LAYOUTS === '1' ? [] : ['--no-log-maps-details']),
                  '--prof',
                  '--prof-sampling-interval=100',
                  '--trace-opt',
                  '--trace-turbo-inlining',
                  ...(process.env.LABS_INSPECT_BYTECODE === '1' ? ['--print-bytecode'] : []),
                  '--no-concurrent-recompilation',
                ]),
          ];
      execFileSync(process.execPath, [...process.execArgv, ...flags, process.argv[1]], {
        stdio: ['ignore', traces ?? 'inherit', 'inherit'],
        env,
      });
    }
    const result = JSON.parse(readFileSync(resultFile, 'utf-8')) as {
      trial: Trial;
      calibrationRate: number;
    };
    if (trace) {
      // The worker has exited, so V8 has released the logs it marked.
      const read = readNodeDeopts(trace);
      for (const run of result.trial.runs) {
        const optimization = run.stats?.optimization;
        if (!optimization?.window) continue;
        if (process.env.LABS_INSPECT) run.inspection = readNodeInspection(trace, optimization.window);
        // A bailout only counts against a workload Labs asked TurboFan to compile.
        if (optimization.target === 'TurboFan')
          optimization.deoptimized = [read(optimization.window)];
        delete optimization.window;
      }
    }
    return result;
  } catch (err) {
    throw new Error(`isolated bench "${trial?._name ?? index}" failed: ${String(err)}`, {
      cause: err,
    });
  } finally {
    if (traces !== undefined) closeSync(traces);
    if (trace) rmSync(trace, { recursive: true, force: true });
    rmSync(resultFile, { force: true });
  }
}

/** Range across blocks and the median of the block medians. */
function mergeRange(list: Array<{ min: number; max: number; p50: number }>): {
  min: number;
  max: number;
  p50: number;
} {
  return {
    min: Math.min(...list.map((v) => v.min)),
    max: Math.max(...list.map((v) => v.max)),
    p50: median(list.map((v) => v.p50)),
  };
}

/**
 * Pools samples across blocks and recomputes headline stats, keeping each
 * block's median, calibration rate, and within-block spread so between-run
 * variance and per-process noise both stay observable. Counters and debug
 * come from the pilot.
 */
function mergeStats(list: Stats[], calibrationRates: number[]): Stats {
  let total = 0;
  for (const s of list) total += s.samples.length;
  const pooled = new Float64Array(total);
  for (let i = 0, offset = 0; i < list.length; offset += list[i++].samples.length) {
    pooled.set(list[i].samples, offset);
  }
  const profile = list[0].frames;
  const heaps = list.map((s) => s.heap).filter(Boolean) as NonNullable<Stats['heap']>[];
  const gcs = list.map((s) => s.gc).filter((gc) => gc && 'total' in gc) as GcStats[];
  const medians = list.map((s) => s.p50);
  const vrams = list.flatMap((s) => (s.vram === undefined ? [] : [s.vram]));
  const timingShift = list.some((s) => s.timingShift)
    ? true
    : list.every((s) => s.timingShift === false)
      ? false
      : undefined;
  const clockFloor = Math.max(...list.map((s) => s.clockFloor ?? 0));

  return {
    ...list[0],
    ...(list[0].measurements
      ? { measurements: mergeMeasurements(list.map((s) => s.measurements!)) }
      : {}),
    ...sampleStats(pooled, profile ? 'nearest' : 'lower'),
    ticks: list.reduce((a, s) => a + s.ticks, 0),
    timingShift,
    ...(clockFloor > 0 ? { clockFloor } : {}),
    ...(heaps.length === list.length ? { heap: mergeRange(heaps) } : {}),
    gc: gcs.length === list.length ? mergeGc(gcs) : undefined,
    ...(vrams.length === list.length
      ? {
          vram: {
            resident: median(vrams.map((v) => v.resident)),
            perPass: median(vrams.map((v) => v.perPass)),
          },
        }
      : {}),
    ...(list.some((stats) => stats.optimization)
      ? {
          optimization: {
            ...(list.every((stats) => stats.optimization?.mode === list[0].optimization?.mode)
              ? { mode: list[0].optimization?.mode }
              : {}),
            ...(list[0].optimization?.natural ? { natural: list[0].optimization.natural } : {}),
            ...(list.some((stats) => stats.optimization?.benchmark)
              ? { benchmark: list.flatMap((stats) => stats.optimization?.benchmark ?? [null]) }
              : {}),
            ...(list.some((stats) => stats.optimization?.benchmarkEnd)
              ? { benchmarkEnd: list.flatMap((stats) => stats.optimization?.benchmarkEnd ?? [null]) }
              : {}),
            ...(list.every((s) => s.optimization?.target === 'TurboFan')
              ? { target: 'TurboFan' as const }
              : {}),
            ...(list.some((s) => s.optimization?.deoptimized)
              ? { deoptimized: list.flatMap((s) => s.optimization?.deoptimized ?? [null]) }
              : {}),
            workload: list.flatMap((stats) => stats.optimization?.workload ?? [null]),
            ...(list.some((stats) => stats.optimization?.harness)
              ? {
                  harness: list.flatMap((stats) => stats.optimization?.harness ?? [null]),
                }
              : {}),
          },
        }
      : {}),
    // `freqs` is retained in the saved schema for compatibility. The values
    // are software calibration rates, not literal hardware frequencies.
    ...(profile
      ? { frames: { ...profile, traces: list.flatMap((s) => s.frames!.traces) } }
      : {
          blocks: {
            medians,
            freqs: calibrationRates,
            spreads: list.map((s) => relativeSpread(s.samples)),
          },
        }),
  };
}

interface CaseBlock {
  run: Run;
  calibrationRate: number;
}

function mergeCase(parts: CaseBlock[]): Run {
  const { run } = parts[0];
  const stats: Stats[] = [];
  for (const { run: block } of parts) {
    if (block.skipped || block.error !== undefined) return block;
    if (!block.stats)
      return {
        ...run,
        stats: undefined,
        error: new Error('Benchmark block produced no measurements'),
      };
    if (block.stats.kind !== run.stats?.kind || block.stats.argsDigest !== run.stats.argsDigest)
      return { ...run, stats: undefined, error: new Error('Benchmark case changed between blocks') };
    if (
      measurementSchema(block.stats.measurements) !== measurementSchema(run.stats.measurements) ||
      JSON.stringify(block.stats.plan?.reported) !== JSON.stringify(run.stats.plan?.reported)
    )
      return {
        ...run,
        stats: undefined,
        error: new Error('Reported measurements changed between blocks'),
      };
    if (run.stats?.frames) {
      const profile = block.stats.frames;
      const mismatch = profile ? replayMismatch(run.stats.frames, profile) : 'missing trace';
      if (mismatch)
        return {
          ...run,
          stats: undefined,
          error: new Error('Frame replay changed between blocks ✦ ' + mismatch),
        };
    }
    stats.push(block.stats);
  }
  if (stats.length < 2) return run;
  const snapshots = stats.map((s) => s.snapshot).filter((s) => s !== undefined);
  const [first, ...rest] = snapshots;
  const tolerance = Number(process.env.LABS_SNAPSHOT_TOLERANCE ?? 1e-9);
  // A candidate's first replay may already differ from the eventual baseline.
  const snapshotVariants =
    stats[0].frames && snapshots.length === stats.length
      ? rest.filter((snapshot) => snapshotsDiffer(first, snapshot, 0))
      : undefined;
  const varyingOutput =
    snapshots.length > 0 &&
    (snapshots.length !== stats.length ||
      (snapshotVariants ?? rest).some((snapshot) => snapshotsDiffer(first, snapshot, tolerance)));
  if (varyingOutput) {
    console.error(
      `labs: bench "${run.name || 'anonymous'}" produced different snapshots across blocks`
    );
  }
  return {
    ...run,
    stats: {
      ...mergeStats(
        stats,
        parts.map((p) => p.calibrationRate)
      ),
      unsettled: stats.some((s) => s.unsettled),
      varyingOutput,
      snapshotVariants,
      ...mergeWarmup(stats),
    },
  };
}

/** Median warmup settle time across the blocks that settled. */
function mergeWarmup(stats: Stats[]): Pick<Stats, 'warmup'> {
  const warmups = stats.flatMap((s) => (s.warmup ? [s.warmup] : [])).sort((a, b) => a.time - b.time);
  return warmups.length
    ? {
        warmup: {
          ...warmups[warmups.length >> 1],
          ...(warmups.length < stats.length
            ? { blocks: { settled: warmups.length, total: stats.length } }
            : {}),
        },
      }
    : {};
}

/**
 * Runs every bench as `blocks` blocks with a fresh child process for each of
 * its cases, so a case never times code the engine shaped for an earlier one.
 * Block 0 is the pilot: it samples until the block budget and sample floor are
 * both met, and its measurement plan freezes the remaining blocks. Blocks are
 * scheduled round robin across benches so each bench's blocks span the whole
 * sitting and between-block spread samples real environment drift, not just
 * adjacent seconds.
 */
function makeBlockExecutor(
  blocks: number,
  runTrial: (
    index: number,
    only: number,
    plans?: BlockPlan[],
    observeGc?: boolean
  ) => Promise<BlockResult>
) {
  return async (jobs: BlockJob[]): Promise<Map<number, Trial>> => {
    emit({
      type: 'start',
      blocks,
      benches: jobs.map(({ names, ...job }) => ({ ...job, cases: names.length })),
    });

    // Pair the same expanded case names that comparison indexes, regardless of registration order.
    const seen = new Set<string>();
    const groups = jobs.map((job) => ({
      job,
      trial: undefined as Trial | undefined,
      plans: [] as BlockPlan[],
      cases: job.names.map((name, only) => {
        const key = job.frames ? caseId(job.group, name) : '';
        if (key && seen.has(key)) throw new Error('Duplicate frame case ' + key);
        if (key) seen.add(key);
        return { only, key, parts: [] as CaseBlock[] };
      }),
    }));
    const order = groups.flatMap((group) => group.cases.map((entry) => ({ group, entry })));
    const interleaved = process.env.LABS_INTERLEAVED;
    if (interleaved)
      order.sort(({ entry: a }, { entry: b }) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    for (let block = 0; block < blocks; block++) {
      const durations = new Map<number, number>();
      for (const { group, entry } of order) {
        const {
          job: { index, gc, frames },
          plans,
          cases,
        } = group;
        const { key, only, parts } = entry;
        if (block && (!plans[only] || (!frames && cases.some((c) => !plans[c.only])))) continue;
        const pair = await takeTurn(interleaved ? { type: 'block', block, key } : 'turn');
        if (!durations.has(index)) emit({ type: 'bench', index, block });
        const started = performance.now();
        const part = await runTrial(index, only, block ? plans : undefined, gc);
        const run = part.trial.runs[only];
        if (run.name !== group.job.names[only])
          throw new Error('Benchmark case changed during measurement');
        const trace = run.stats?.frames?.traces[0];
        if (trace) {
          trace.cpuRate = part.calibrationRate;
          if (pair) trace.pair = pair;
        }
        group.trial ??= part.trial;
        parts.push({ run, calibrationRate: part.calibrationRate });
        if (block === 0 && run.stats?.plan) plans[only] = run.stats.plan;
        const duration = (durations.get(index) ?? 0) + performance.now() - started;
        durations.set(index, duration);
        if (cases.some((c) => c.parts.length <= block && (!block || plans[c.only]))) continue;
        const runs = cases.map((c) => c.parts[block]?.run);
        const failed = runs.find((r) => r?.error !== undefined);
        const skipped = runs.find((r) => r?.skipped)?.skipped;
        emit({
          type: 'block',
          index,
          block,
          duration,
          ...(runs.length === 1 && run.stats ? { median: run.stats.p50 } : {}),
          ...(skipped && !failed ? { skipped } : {}),
          ...(failed
            ? { error: String((failed.error as { message?: unknown })?.message ?? failed.error) }
            : {}),
        });
      }
    }
    const results = new Map<number, Trial>();
    for (const { job, cases, trial } of groups) {
      if (!trial) throw new Error('No cases for ' + job.name);
      results.set(job.index, { ...trial, runs: cases.map((c) => mergeCase(c.parts)) });
    }
    return results;
  };
}

async function main(): Promise<void> {
  await takeTurn();
  // Interleaved workers share one terminal, so each names its tree before its
  // first line of output.
  let label = process.env.LABS_LABEL;
  const print = (s: unknown) => {
    if (label) _print(label);
    label = undefined;
    _print(s);
  };
  let result: Awaited<ReturnType<typeof runBrowser>>;
  const runtime = process.env.LABS_RUNTIME;
  if (runtime === 'chrome' || runtime === 'firefox' || runtime === 'webkit') {
    const { runBrowser } = await import('../browser-runner.ts');
    result = await runBrowser({
      file: file!,
      runtime,
      tune: parseTuneEnv(),
      grepTags: process.env.LABS_GREP_TAGS,
      grepName: process.env.LABS_GREP_NAME,
      launch: process.env.LABS_BROWSER ? JSON.parse(process.env.LABS_BROWSER) : undefined,
      snapshotTolerance:
        process.env.LABS_SNAPSHOT_TOLERANCE === undefined
          ? undefined
          : Number(process.env.LABS_SNAPSHOT_TOLERANCE),
      execute: (jobs, runTrial) => makeBlockExecutor(blockCount(), runTrial)(jobs),
      beforeDiagnostics: async () => {
        await takeTurn('diagnostics');
      },
    });
    if (!progress) {
      renderReport(
        result.context,
        { print, colors: colors() },
        result.layout.map((collection, index) => ({
          ...collection,
          trials: result.benchmarks
            .filter((trial) => trial.group === index)
            .map((bench) => ({
              bench,
              gcMode: bench.gcMode,
              compact: bench.style.compact,
              highlight: bench.style.highlight,
            })),
        }))
      );
    }
  } else {
    await import(file!);
    const registry = getBenchRegistry();
    const execute = makeBlockExecutor(blockCount(), async (index, only, plans, observeGc) =>
      runTrialChild(
        { _name: registry[index]?.alias },
        index,
        {
          LABS_ONLY_CASE: String(only),
          ...(plans ? { LABS_BLOCK_PLANS: JSON.stringify(plans) } : {}),
        },
        observeGc
      )
    );
    const measured = await run({
      tune: parseTuneEnv(),
      execute: (jobs: Array<{ trial: B; index: number }>) => execute(blockJobs(jobs, registry)),
      print: progress ? () => {} : print,
    });
    const postFreq = await calibrateFreq();
    for (let i = 0; i < measured.benchmarks.length; i++) {
      Object.assign(measured.benchmarks[i], { groupName: registry[i]?.groupName ?? '' });
    }
    result = { ...measured, environment: { postFreq } };
  }

  if (process.env.LABS_RESULT_FILE) {
    writeFileSync(process.env.LABS_RESULT_FILE, JSON.stringify(result, errorReplacer));
  }
}

const onlyIndex = process.env.LABS_ONLY_INDEX;
void (onlyIndex !== undefined ? childMain(Number(onlyIndex)) : main()).catch((error: unknown) => {
  if (!process.send || !(error instanceof RuntimeLaunchError)) {
    console.error(error instanceof RuntimeLaunchError ? error.message : error);
  }
  if (process.send) {
    process.send(
      { type: 'labs:error', message: error instanceof Error ? error.message : String(error) },
      () => process.exit(1)
    );
  } else process.exit(1);
});
