import {
  nativeFrameMetrics,
  measurementSchema,
  collectMeasurements,
  planSteps,
  type InputContext,
  type StepOptions,
  type StepState,
  type StepResult,
  type Row,
  type Resume,
  type Measurements,
  type Sample,
} from './measurements.ts';
import { frameMetricIssue } from '../frame-summary.ts';
import { median, sampleStats } from '../stats.ts';
import { GcObservation, GcScope } from './lib/gc.ts';
import { recordPass, webglTimer, type GpuPass, type gpuScope } from './lib/gpu.ts';
import { calibrateFrameRate, runFrameLoop } from './lib/frame-loop.ts';
import { clockWarning } from './lib/clock.ts';
import { now as runtimeNow } from './lib/runtime.ts';
import { samplingShift } from './lib/warmup.ts';
import type { BlockPlan, MeasureOptions, Stats } from './types.ts';
import { argumentDigest } from './lib/snapshot.ts';

export interface FrameOptions extends StepOptions {
  hz?: number | 'uncapped';
  stepHz?: number;
}

export interface Frame<Input = unknown> extends Sample<Input> {
  readonly frame: number;
  readonly time: number;
  readonly delta: number;
}

type Counters = Row | void;
type Step<Input> = (frame: Frame<Input>) => Counters;
type Scene<Input = unknown> =
  | Step<Input>
  | ({ input?: (context: InputContext) => Input } & (
      { step: Step<Input>; gl?: WebGL2RenderingContext } | GpuPass<Frame<Input>, Counters>
    ));
export type FrameBench<Input = unknown> = (
  state: StepState
) =>
  | Generator<Scene<Input>, StepResult | void, void>
  | AsyncGenerator<Scene<Input>, StepResult | void, void>;

export interface FrameTrace {
  measurements?: Measurements;
  intervalMs: number[];
  workMs: number[];
  gpuMs?: number[];
  drawCalls?: number[];
  memoryBytes?: number[];
  pair?: string;
  idleHz?: number;
  cpuRate?: number;
  pairedCpuRate?: number;
  elapsedMs?: number;
}

export interface FrameProfile {
  loop: 'raf' | 'paced' | 'uncapped';
  native?: boolean;
  frames: number;
  warmup: number;
  hz: number;
  seed: number;
  args?: string;
  inputs?: string;
  metric: NonNullable<FrameOptions['metric']>;
  viewport?: number[];
  renderSizes?: [frame: number, width: number, height: number][];
  renderer?: string;
  traces: FrameTrace[];
}

// All profile fields describe the workload. Per-replay observations belong in traces.
export function replayMismatch(a: FrameProfile, b: FrameProfile) {
  if (measurementSchema(a.traces[0]?.measurements) !== measurementSchema(b.traces[0]?.measurements))
    return 'measurements';
  const fields = Object.keys({ ...a, ...b }) as (keyof FrameProfile)[];
  return fields.find((key) => key !== 'traces' && JSON.stringify(a[key]) !== JSON.stringify(b[key]));
}

export async function planFrames(
  options: FrameOptions,
  { frameHz, args }: Pick<BlockPlan, 'frameHz'> & Pick<MeasureOptions, 'args'>
) {
  const { hz: target, metric = target === 'uncapped' ? 'work' : 'stutter' } = options;
  if (target !== 'uncapped' && options.stepHz !== undefined)
    throw new TypeError("stepHz requires hz: 'uncapped'");
  const rate = target === 'uncapped' ? options.stepHz : target;
  if (rate !== undefined && (!Number.isFinite(rate) || rate <= 0 || 1000 / rate > 2147483647))
    throw new RangeError('Expected a positive finite frame rate');
  if (typeof metric !== 'string' || !metric) throw new TypeError('Invalid frame metric');
  const bound = args && argumentDigest(args);
  const browser = typeof window !== 'undefined';
  const loop = target === 'uncapped' ? 'uncapped' : browser ? 'raf' : 'paced';
  const issue = frameMetricIssue(loop, metric);
  if (issue) throw new TypeError(issue);
  const plan = planSteps(options);
  const native = loop === 'raf' && target === undefined;
  const idleHz = target === 'uncapped' ? undefined : await calibrateFrameRate(browser, target);
  const hz = rate ?? (native ? (frameHz ?? Math.max(1, Math.round(idleHz!))) : 60);
  const { samples: frames, warmup, state } = plan;
  const profile: FrameProfile = { loop, frames, warmup, hz, seed: state.seed, metric, traces: [] };
  if (native) profile.native = true;
  if (bound) profile.args = bound;
  if (browser) profile.viewport = [innerWidth, innerHeight, devicePixelRatio];
  return { profile, idleHz, plan };
}

export function rejectUncappedGpu(): never {
  throw new TypeError(
    "Uncapped runs require a synchronous CPU step. Remove hz: 'uncapped' to run a GPU scene."
  );
}

async function prepareScene(
  scene: Scene,
  profile: FrameProfile,
  gpu: ReturnType<typeof gpuScope>
): Promise<{
  step(frame: Frame, index: number): Counters;
  checkSize?(frame: number): void;
  begin?(): void;
  end?(): void;
  read?(): Promise<number[] | undefined>;
  dispose?(): void;
}> {
  if (typeof scene === 'function') return { step: scene };
  if ('step' in scene && !scene.gl) return { step: scene.step };
  if (profile.loop === 'uncapped') rejectUncappedGpu();
  function recordSize(frame: number, width: number, height: number) {
    const sizes = (profile.renderSizes ??= []);
    const last = sizes.at(-1);
    if (!last || last[1] !== width || last[2] !== height) sizes.push([frame, width, height]);
  }
  if ('step' in scene && scene.gl) {
    const { gl } = scene;
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    profile.renderer = gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
    const timer = webglTimer(gl, profile.metric === 'gpu');
    return {
      step: scene.step.bind(scene),
      checkSize: (frame) => recordSize(frame, gl.drawingBufferWidth, gl.drawingBufferHeight),
      ...timer,
      async read() {
        const values = await timer?.read();
        if (gl.isContextLost()) throw new Error('WebGL context lost during frame benchmark');
        return values;
      },
    };
  }
  if (!('compute' in scene || 'render' in scene))
    throw new TypeError('Expected a frame step or GPU pass');
  const device = await gpu.get();
  profile.renderer =
    'WebGPU ' +
    [device.adapterInfo?.vendor, device.adapterInfo?.architecture].filter(Boolean).join(' ');
  let target: GPUTextureView | GPUTexture;
  const pass = recordPass(device, scene, profile.frames, (view) => {
    target = view;
  });
  if ('compute' in scene) return pass;
  return {
    ...pass,
    checkSize(frame) {
      const size = gpu.renderSize(target);
      recordSize(frame, size.width, size.height);
    },
  };
}

export async function captureFrames(
  { profile, idleHz, plan }: Awaited<ReturnType<typeof planFrames>>,
  scene: Scene,
  options: MeasureOptions,
  gpu: ReturnType<typeof gpuScope>,
  resume: Resume
): Promise<Stats> {
  const { frames, warmup, hz } = profile;
  const { steps: samples, inputs } = plan.prepare(
    typeof scene === 'function' ? undefined : scene.input
  );
  if (inputs) profile.inputs = inputs;
  const delta = 1000 / hz;
  const steps = samples.map(({ index, progress, input }) => ({
    index,
    progress,
    input,
    frame: index,
    time: index * delta,
    delta,
  }));
  const measurements = collectMeasurements(frames, warmup);
  const now = options.now ?? runtimeNow;
  const observer = options.sample_gc ? await GcObservation.create() : undefined;
  const observation = new GcScope(observer);
  const prepared = await prepareScene(scene, profile, gpu);
  const starts = new Float64Array(frames + 1);
  const work = new Float64Array(frames);
  const trace: FrameTrace = { intervalMs: [], workMs: [] };
  if (idleHz !== undefined) trace.idleHz = idleHz;
  let i = 0;
  try {
    // Verify native trace coverage before the first warm-up step.
    if (observer && typeof options.gc === 'function' && !options.gc.fallback) options.gc();
    await runFrameLoop(profile, idleHz, () => {
      const index = i - warmup;
      if (index === 0) observation.start();
      const start = now();
      if (index >= 0) starts[index] = start;
      if (index === frames) return false;
      if (index >= 0) prepared.begin?.();
      const before = now();
      let result;
      try {
        result = prepared.step(steps[i], index);
        if (index >= 0) work[index] = now() - before;
      } finally {
        if (index >= 0) prepared.end?.();
      }
      prepared.checkSize?.(i);
      measurements.add(i, result);
      i++;
      return true;
    });
    const elapsed = starts[frames] - starts[0];
    const gc = await observation.finish(elapsed, frames, now === runtimeNow);
    trace.elapsedMs = elapsed / 1e6;
    trace.intervalMs = Array.from(work, (_, j) => (starts[j + 1] - starts[j]) / 1e6);
    trace.workMs = Array.from(work, (ns) => ns / 1e6);
    const gpuNs = await prepared.read?.();
    if (gpuNs?.every((v) => Number.isFinite(v) && v >= 0)) trace.gpuMs = gpuNs.map((ns) => ns / 1e6);
    const { snapshot, measurements: columns } = await resume();
    const { metric } = profile;
    const data = measurements.finish(
      columns,
      nativeFrameMetrics.includes(metric) ? undefined : metric
    );
    if (data) {
      for (const name of ['drawCalls', 'memoryBytes'] as const) {
        if (!data[name]) continue;
        trace[name] = data[name].values;
        delete data[name];
      }
      if (Object.keys(data).length) trace.measurements = data;
    }
    profile.traces.push(trace);
    const observed =
      data?.[metric]?.values ??
      (metric === 'gpu' ? trace.gpuMs : metric === 'work' ? trace.workMs : trace.intervalMs);
    return {
      ...frameStats(profile),
      ...(snapshot !== undefined ? { snapshot } : {}),
      gc,
      timingShift: observed && samplingShift(Float64Array.from(observed), options.warmup_tolerance!),
      ...(profile.metric === 'work'
        ? clockWarning(median(trace.workMs) * 1e6, options.batch_floor)
        : {}),
    };
  } finally {
    observation.cancel();
    prepared.dispose?.();
  }
}

/** Keep the original order for the graph. The shared stats use nanoseconds. */
export function frameStats(profile: FrameProfile): Stats {
  const samples = Float64Array.from(
    profile.traces.flatMap((t) => t.intervalMs),
    (ms) => ms * 1e6
  );
  return {
    kind: 'frames',
    frames: profile,
    debug: '',
    ticks: samples.length,
    ...sampleStats(samples, 'nearest'),
    plan: {
      batch: false,
      batch_samples: 1,
      batch_unroll: 1,
      samples: profile.frames,
      ...(profile.native ? { frameHz: profile.hz } : {}),
    },
  };
}
