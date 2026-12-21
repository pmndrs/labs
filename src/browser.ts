import { getBenchRegistry } from './index.ts';
import { measure, run } from './bench/index.ts';
import { blockJobs, runTrialAt, trialAt, type B } from './bench/main.ts';
import { gpuDevice, probeGpuRate } from './bench/lib/gpu.ts';
import type { BlockPlan, MeasureOptions, Trial } from './bench/types.ts';
import { ChromeGcObservation } from './bench/lib/chrome-gc.ts';
import { WebkitGcObservation } from './bench/lib/webkit-gc.ts';
import { calibrateClock } from './bench/lib/clock.ts';
import { Unavailable } from './bench/requirements.ts';
import { gc } from './bench/lib/runtime.ts';

export {
  assert,
  AssertionError,
  bench,
  defineConfig,
  getBenchRegistry,
  group,
  ms,
  webgl,
  webgpu,
} from './index.ts';

export interface BlockResult {
  trial: Trial;
  calibrationRate: number;
}

export interface BrowserCalibration {
  clock: MeasureOptions;
  calibrationRate: number;
}

/** Preserve errors when results cross the browser connection. */
function jsonSafe<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_, value) =>
      value instanceof Error
        ? { name: value.name, message: value.message, stack: value.stack }
        : value
    )
  );
}

export const browserHarness = {
  async run(tune: MeasureOptions) {
    const clock = { ...calibrateClock(), ...(gc.fallback ? { gc: false as const } : {}) };
    const result = await run({
      format: 'quiet',
      calibrate: clock,
      tune: { ...clock, ...tune, heap: false },
      execute: async (jobs: Array<{ trial: B; index: number }>) =>
        new Map(await (globalThis as any).__labsExecute(blockJobs(jobs, getBenchRegistry()))),
    });
    const registry = getBenchRegistry();
    result.benchmarks.forEach((trial, index) => {
      Object.assign(trial, { groupName: registry[index]?.groupName ?? '' });
    });
    const calibration = await measure(() => {}, {
      ...clock,
      batch_unroll: 1,
      min_cpu_time: 1e8,
    });
    return jsonSafe({ ...result, environment: { postFreq: 1 / calibration.avg } });
  },

  async calibrate(): Promise<BrowserCalibration> {
    const clock = { ...calibrateClock(), ...(gc.fallback ? { gc: false as const } : {}) };
    const calibration = await measure(() => {}, {
      ...clock,
      batch_unroll: 1,
      min_cpu_time: 5e7,
    });
    return { clock, calibrationRate: 1 / calibration.avg };
  },

  async trial(
    index: number,
    tune: MeasureOptions,
    plans?: BlockPlan[],
    calibration?: BrowserCalibration,
    observe: false | 'chrome' | 'firefox' | 'webkit' = false,
    only?: number
  ): Promise<BlockResult> {
    const prepared = calibration ?? (await browserHarness.calibrate());
    let sequence = 0;
    if (observe) {
      Object.assign(globalThis, {
        __LABS_GC_OBSERVER: async () => {
          if (observe === 'chrome') await (globalThis as any).__labsStartGc();
          return observe === 'webkit'
            ? new WebkitGcObservation()
            : new ChromeGcObservation(sequence++);
        },
      });
    }
    try {
      // A GPU bench's blocks are judged against the GPU's speed, not the CPU's
      let calibrationRate = prepared.calibrationRate;
      if (trialAt(index).mode === 'gpu') {
        try {
          calibrationRate = await probeGpuRate(await gpuDevice());
        } catch (error) {
          // A missing device is reported by the trial with the same device request.
          if (!(error instanceof Unavailable)) throw error;
        }
      }
      const trial = await runTrialAt(index, { ...prepared.clock, ...tune, heap: false }, plans, only);
      return jsonSafe({ trial, calibrationRate });
    } finally {
      delete (globalThis as any).__LABS_GC_OBSERVER;
    }
  },

  async diagnose(index: number, tune: MeasureOptions, plans: BlockPlan[]): Promise<Trial> {
    return jsonSafe(await runTrialAt(index, { ...calibrateClock(), ...tune }, plans));
  },
};
